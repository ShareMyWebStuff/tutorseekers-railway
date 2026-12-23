import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PerformanceContext } from "./context";
import { groupSizes } from "./group-model";
import { sanitizePerformancePlan } from "./sql-plans";

export type GroupActor = { userId: string; identityId: string; email: string; role: string };
export async function seedRooms(ctx: PerformanceContext) {
  await ctx.assertOwned();
  const { pool, config } = ctx;
  const [registered, tutors, history] = groupSizes[config.profile];
  // Keep the direct-message control accounts intact. Only eligible adults
  // outside the bilateral blocking controls enter the measured cohort.
  const extra = registered - ctx.handle.dataset.counts.users;
  await pool.query(
    `CREATE TABLE group_fixture AS SELECT n,gen_random_uuid()::text AS uid,
    gen_random_uuid() AS identity FROM generate_series(1,$1::int) n`,
    [extra],
  );
  if (extra) {
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role)
      SELECT uid,'Synthetic learner '||n,uid||'@example.test',true,CASE WHEN n%10=0 THEN 'tutor' ELSE 'student' END FROM group_fixture`);
    await pool.query(`INSERT INTO account(id,"accountId","providerId","userId",password,"updatedAt")
      SELECT gen_random_uuid()::text,uid,'credential',uid,credential.password,clock_timestamp()
      FROM group_fixture CROSS JOIN (SELECT password FROM account WHERE "providerId"='credential' LIMIT 1) credential`);
    await pool.query('INSERT INTO messaging_identity(id,"userId") SELECT identity,uid FROM group_fixture');
    await pool.query(`INSERT INTO messaging_profile("userId","ageCategory","tutorVerificationStatus","messagingStatus")
      SELECT uid,'adult',CASE WHEN n%10=0 THEN 'verified' ELSE 'unverified' END,'enabled' FROM group_fixture`);
  }
  const actors = (
    await pool.query<GroupActor>(`SELECT u.id AS "userId",i.id AS "identityId",u.email,u.role FROM "user" u
    JOIN messaging_identity i ON i."userId"=u.id JOIN messaging_profile p ON p."userId"=u.id
    WHERE p."ageCategory"='adult' AND p."messagingStatus"='enabled' AND u.role IN ('student','parent_guardian','tutor')
    AND (u.role<>'tutor' OR p."tutorVerificationStatus"='verified')
    AND NOT EXISTS(SELECT FROM user_block b WHERE i.id IN (b."blockerIdentityId",b."blockedIdentityId"))
    ORDER BY u.email`)
  ).rows;
  assert(actors.length > config.users && actors.some((a) => a.role === "tutor"));
  const teacher = actors.splice(
    actors.findIndex((a) => a.role === "tutor"),
    1,
  )[0];
  actors.unshift(
    actors.splice(
      actors.findIndex((a) => a.role === "tutor"),
      1,
    )[0],
  );
  const cohort = actors.slice(0, config.users);
  const users = cohort.map((a) => a.userId);
  await pool.query(
    `INSERT INTO account_presence_preference("userId","shareRoomPresence","shareRoomTyping")
    SELECT unnest($1::text[]),true,true ON CONFLICT ("userId") DO UPDATE SET "shareRoomPresence"=true,"shareRoomTyping"=true`,
    [users],
  );
  await pool.query(
    `INSERT INTO account_group_notification_preference("userId",enabled,sound,content)
    SELECT unnest($1::text[]),true,false,'generic' ON CONFLICT ("userId") DO UPDATE SET enabled=true`,
    [users],
  );
  const rooms = Array.from({ length: tutors + 6 }, () => randomUUID());
  const ids = actors.map((a) => a.identityId);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO chat_room (id,"ownershipType","ownerIdentityId","createdByIdentityId",name,visibility,audience,status,"maxMembers")
    SELECT id,CASE WHEN n<=6 THEN 'platform' ELSE 'tutor' END,CASE WHEN n=7 THEN $4::uuid WHEN n>6 THEN $2::uuid END,
    CASE WHEN n=7 THEN $4::uuid WHEN n>6 THEN $2::uuid ELSE $3::uuid END,'Fictional geometry '||n,'public','adults','active',
    CASE WHEN n<=6 THEN 10000 ELSE 100 END FROM unnest($1::uuid[]) WITH ORDINALITY r(id,n)`,
      [rooms, teacher.identityId, ctx.handle.dataset.controls.restricted.identityId, ids[0]],
    );
    await client.query(
      `INSERT INTO chat_room_member("roomId","identityId") SELECT id,"ownerIdentityId" FROM chat_room WHERE "ownershipType"='tutor'`,
    );
    await client.query(`INSERT INTO chat_room_audit_event("roomId","actorIdentityId","eventType")
    SELECT id,"createdByIdentityId",'room_created' FROM chat_room`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  const buckets = Math.min(5, Math.floor(config.users / 2));
  for (const [i, id] of rooms.entries()) {
    ctx.signal.throwIfAborted();
    const members =
      i === 0
        ? ids.slice(0, Math.max(config.users, Math.min(300, ids.length)))
        : i <= 5
          ? [teacher.identityId, ...ids.filter((_, j) => j % buckets === i - 1).slice(0, Math.max(15, config.users))]
          : [
              i === 6 ? ids[0] : teacher.identityId,
              ...Array.from({ length: 8 + (i % 12) }, (_, j) => ids[(i * 7 + j) % ids.length]),
            ];
    if (members.length === 1) members.push(ids[0]);
    await pool.query(`INSERT INTO chat_room_member("roomId","identityId") SELECT $1,unnest($2::uuid[])`, [
      id,
      i > 5 ? members.slice(1) : members,
    ]);
    const count = Math.floor(history / rooms.length) + (i < history % rooms.length ? 1 : 0);
    await pool.query(
      `INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId")
      SELECT $1::uuid,($2::uuid[])[1+(n%$3::int)],0,'Lesson '||$1::uuid::text||' geometry '||n,gen_random_uuid()
      FROM generate_series(1,$4::int) n ORDER BY n`,
      [id, members, members.length, count],
    );
  }
  // A re-admitted participant retains the established history floor.
  for (const state of ["left", "active"]) {
    await pool.query(`UPDATE chat_room_member SET "membershipStatus"=$1 WHERE "roomId"=$2 AND "identityId"=$3`, [
      state,
      rooms.at(-1),
      ids[((rooms.length - 1) * 7) % ids.length],
    ]);
  }
  for (const table of ["chat_room_member", "chat_room_message", "chat_room", "messaging_identity", "messaging_profile"])
    await pool.query("ANALYZE " + table);
  const sizes = (
    await pool.query(
      `SELECT (SELECT count(*)::int FROM "user") AS registered,
    (SELECT count(*)::int FROM chat_room_member) AS memberships,
    (SELECT count(*)::int FROM chat_room_message) AS history,
    (SELECT count(*)::int FROM chat_room_member WHERE "roomId"=$1) AS popular`,
      [rooms[0]],
    )
  ).rows[0];
  assert.equal(sizes.history, history);
  assert.equal(sizes.registered, registered);
  return { cohort, rooms, buckets, sizes: { ...sizes, platform: 6, tutors } };
}

export async function inspectGroupPlans(ctx: PerformanceContext, room: string, identity: string) {
  const cases = [
    [
      "current",
      'SELECT id,body FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence" DESC LIMIT 50',
      [room],
    ],
    [
      "older",
      'SELECT id,body FROM chat_room_message WHERE "roomId"=$1 AND "messageSequence"<60 ORDER BY "messageSequence" DESC LIMIT 50',
      [room],
    ],
    ["membership", 'SELECT * FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room, identity]],
    ["sequence", 'SELECT "nextMessageSequence" FROM chat_room WHERE id=$1 FOR UPDATE', [room]],
    [
      "unread",
      'SELECT count(*) FROM chat_room_message WHERE "roomId"=$1 AND "messageSequence">20 AND "senderIdentityId"<>$2',
      [room, identity],
    ],
    [
      "directory",
      "SELECT id FROM chat_room WHERE status='active' AND visibility='public' ORDER BY name,id LIMIT 25",
      [],
    ],
  ] as const;
  const results: Record<string, unknown> = {};
  for (const [label, sql, params] of cases) {
    const r = await ctx.pool.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql, [...params]);
    results[label] = sanitizePerformancePlan(r.rows[0]["QUERY PLAN"]);
  }
  return results;
}
