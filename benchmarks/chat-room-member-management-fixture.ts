import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository";
import { chatRoomLimits } from "../src/lib/chat-rooms/validation";
import { chatActorFor, chatFixture } from "../tests/chat-test-helpers";

export type MemberBenchmarkAccount = Readonly<{ n: number; userId: string; identityId: string; sessionId: string }>;
export type MemberBenchmarkRoom = Readonly<{ members: number; id: string; ownershipType: "tutor" | "platform"; actorAuthority: "room_owner" | "room_moderator"; capacity: number }>;
export const memberBenchmarkNames = { owner: "Benchmark Tutor Owner", target: "Primary Measured Target", moderator: "Benchmark Room Moderator" };
export function memberBenchmarkFailure(error: unknown) {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const code = typeof value.code === "string" && /^[A-Z0-9_]{1,40}$/.test(value.code) ? value.code : null;
  const reason = typeof value.reason === "string" && /^[A-Z0-9_]{1,80}$/.test(value.reason) ? value.reason : null;
  return { name: error instanceof Error ? error.name : "UnknownError", code, reason, message: error instanceof Error ? error.message.slice(0, 500) : "Qualification failed" };
}

/** Synthetic rows retain all normal constraints, provenance and notification
 * triggers. Only canonical repository operations perform measured mutations. */
export async function createMemberBenchmarkFixture(populations: readonly number[], mixed = true, onPhase?: (phase: string) => void) {
  assert(populations.length > 0 && populations.length <= 5 && populations.every(value => Number.isSafeInteger(value) && value >= 25 && value <= 1000));
  onPhase?.("install-owned-schema");
  const f = await chatFixture(undefined, { maxConnections: 12, statementTimeoutMs: 60_000 });
  try {
    onPhase?.("synthetic-accounts");
    const maximum = Math.max(...populations);
    await f.pool.query('CREATE TABLE member_benchmark_account(n integer PRIMARY KEY,"userId" text UNIQUE NOT NULL,"identityId" uuid UNIQUE NOT NULL,"sessionId" text UNIQUE NOT NULL)');
    await f.pool.query('INSERT INTO member_benchmark_account SELECT n,gen_random_uuid()::text,gen_random_uuid(),gen_random_uuid()::text FROM generate_series(0,$1::int) n', [maximum]);
    await f.pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role)
      SELECT "userId",CASE n WHEN 1 THEN $1 WHEN 2 THEN $2 WHEN 3 THEN $3 ELSE 'Synthetic Member '||lpad(n::text,4,'0') END,
      "userId"||'@example.test',true,CASE WHEN n=0 THEN 'admin' WHEN n=1 THEN 'tutor' WHEN n%5=0 THEN 'parent_guardian' ELSE 'student' END
      FROM member_benchmark_account ORDER BY n`, [memberBenchmarkNames.owner, memberBenchmarkNames.target, memberBenchmarkNames.moderator]);
    await f.pool.query('INSERT INTO messaging_identity(id,"userId") SELECT "identityId","userId" FROM member_benchmark_account ORDER BY n');
    onPhase?.("eligible-profiles");
    for (let first = 1; first <= maximum; first += 50) await f.pool.query(`INSERT INTO messaging_profile("userId","ageCategory","tutorVerificationStatus","messagingStatus")
      SELECT "userId",'adult',CASE WHEN n=1 THEN 'verified' ELSE 'unverified' END,'enabled' FROM member_benchmark_account WHERE n BETWEEN $1 AND $2 ORDER BY n`, [first, Math.min(maximum, first + 49)]);
    onPhase?.("sessions-and-actors");
    await f.pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","updatedAt") SELECT "sessionId","userId",gen_random_uuid()::text,clock_timestamp()+interval '4 hours',clock_timestamp() FROM member_benchmark_account ORDER BY n`);
    const accounts = (await f.pool.query<MemberBenchmarkAccount>('SELECT n,"userId","identityId","sessionId" FROM member_benchmark_account ORDER BY n')).rows;
    const actors = { admin: await chatActorFor(accounts[0]), owner: await chatActorFor(accounts[1]), target: await chatActorFor(accounts[2]), moderator: await chatActorFor(accounts[3]) };
    const core = createChatRoomRepository(f.pool), rooms: MemberBenchmarkRoom[] = [];
    for (const members of populations) {
      const ownershipType = members <= chatRoomLimits.tutorMaximumCapacity ? "tutor" : "platform", actorAuthority = ownershipType === "tutor" ? "room_owner" : "room_moderator";
      onPhase?.(`room-${members}-${ownershipType}-creation`);
      const input = { name: `Synthetic member qualification ${members}`, status: "active" as const, visibility: "public" as const, maxMembers: members };
      const room = ownershipType === "tutor" ? await core.createTutorRoom(actors.owner, input) : await core.createPlatformRoom(actors.admin, input);
      if (ownershipType === "platform") await core.addMember(actors.admin, { roomId: room.id, userId: accounts[1].userId, membershipRole: "moderator" });
      rooms.push({ members, id: room.id, ownershipType, actorAuthority, capacity: room.maxMembers });
      onPhase?.(`room-${members}-${ownershipType}-members`);
      await f.pool.query(`INSERT INTO chat_room_member("roomId","identityId","membershipRole") SELECT $1,"identityId",CASE WHEN n=3 OR n%25=0 THEN 'moderator' ELSE 'member' END
        FROM member_benchmark_account WHERE n BETWEEN 2 AND $2 ORDER BY n`, [room.id, members]);
      if (!mixed) continue;
      onPhase?.(`room-${members}-${ownershipType}-restrictions`);
      await f.pool.query(`UPDATE chat_room_member m SET "membershipStatus"='left' FROM member_benchmark_account a WHERE m."roomId"=$1 AND m."identityId"=a."identityId" AND a.n>3 AND a.n%10=3`, [room.id]);
      const secondaryRestrictions = () => f.pool.query(`INSERT INTO chat_room_restriction("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId")
        SELECT $1,a."identityId",$3,'banned',manager."identityId" FROM member_benchmark_account a CROSS JOIN member_benchmark_account manager
        WHERE manager.n=$4 AND a.n BETWEEN 4 AND $2 AND a.n%20=14 ORDER BY a.n`, [room.id, members, ownershipType === "tutor" ? "room_moderator" : "platform_admin", ownershipType === "tutor" ? 3 : 0]);
      // A later higher-authority layer preserves an earlier independent ban.
      // Platform moderators never impose a restriction on their peer moderators.
      if (ownershipType === "tutor") await secondaryRestrictions();
      await f.pool.query(`INSERT INTO chat_room_restriction("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId")
        SELECT $1,a."identityId",$3,CASE a.n%10 WHEN 4 THEN 'restricted' WHEN 5 THEN 'removed' ELSE 'banned' END,manager."identityId"
        FROM member_benchmark_account a CROSS JOIN member_benchmark_account manager WHERE manager.n=1 AND a.n BETWEEN 4 AND $2 AND a.n%10 IN (4,5,6)
          AND ($4::boolean OR a.n%25<>0) ORDER BY a.n`, [room.id, members, actorAuthority, ownershipType === "tutor"]);
      if (ownershipType === "platform") await secondaryRestrictions();
      onPhase?.(`room-${members}-${ownershipType}-posting-layers`);
      await f.pool.query(`INSERT INTO chat_room_posting_mute("roomId","identityId",authority,"imposedByIdentityId","expiresAt","reasonCode")
        SELECT $1,a."identityId",$3,manager."identityId",CASE WHEN a.n%10=8 THEN NULL ELSE clock_timestamp()+interval '24 hours' END,'administrative_correction'
        FROM member_benchmark_account a CROSS JOIN member_benchmark_account manager WHERE manager.n=1 AND a.n BETWEEN 4 AND $2 AND a.n%10 IN (7,8,9) ORDER BY a.n`, [room.id, members, actorAuthority]);
      if (ownershipType === "tutor") await f.pool.query(`INSERT INTO chat_room_posting_mute("roomId","identityId",authority,"imposedByIdentityId","expiresAt","reasonCode")
          SELECT $1,a."identityId",'room_moderator',moderator."identityId",clock_timestamp()+interval '15 minutes','disruptive_behaviour'
          FROM member_benchmark_account a CROSS JOIN member_benchmark_account moderator WHERE moderator.n=3 AND a.n BETWEEN 4 AND $2 AND a.n%10=9 ORDER BY a.n`, [room.id, members]);
      await f.pool.query(`INSERT INTO chat_room_posting_mute("roomId","identityId",authority,"imposedByIdentityId","expiresAt","reasonCode")
        SELECT $1,a."identityId",'platform_admin',administrator."identityId",NULL,'administrative_correction'
        FROM member_benchmark_account a CROSS JOIN member_benchmark_account administrator WHERE administrator.n=0 AND a.n BETWEEN 4 AND $2
          AND CASE WHEN $3::boolean THEN a.n%20=9 ELSE a.n%10=9 END ORDER BY a.n`, [room.id, members, ownershipType === "tutor"]);
    }
    onPhase?.("statistics-and-configuration");
    for (const table of ['"user"', 'session', 'messaging_identity', 'messaging_profile', 'chat_room', 'chat_room_member', 'chat_room_restriction', 'chat_room_posting_mute']) await f.pool.query(`ANALYZE ${table}`);
    const configuration = (await f.pool.query("SELECT version() AS version,current_setting('session_replication_role') AS replication,current_setting('shared_buffers') AS shared_buffers,current_setting('work_mem') AS work_mem")).rows[0];
    assert.equal(configuration.replication, "origin");
    return { ...f, core, accounts, actors, rooms, configuration, secret: `member-qualification-${randomUUID()}-${randomUUID()}` };
  } catch (error) { await f.close(); throw error; }
}
