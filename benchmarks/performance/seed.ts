import assert from "node:assert/strict";
import type { Pool, PoolClient } from "pg";
import { createPerformanceSeedModel, type PerformanceDatasetManifest, type PerformanceDistribution, type PerformanceSeedOptions, type SeedConversation } from "./seed-model.js";

type Database = Pick<Pool, "connect">;

async function assertScope(client: PoolClient, schema: string) {
  const result = await client.query<{ schema: string; replicationRole: string; disabled: number; localTables: number }>(`SELECT current_schema() AS schema,
    current_setting('session_replication_role') AS "replicationRole",
    (SELECT count(*)::int FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND t.tgenabled NOT IN ('O','A')) AS disabled,
    (SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relkind='r' AND c.relname=ANY(ARRAY['user','account','messaging_identity','messaging_profile','guardian_student','conversation','conversation_participant','message','account_presence_preference','user_block','email_notification_intent','push_notification_job'])) AS "localTables"`, [schema]);
  const row = result.rows[0];
  if (!row || row.schema !== schema || row.replicationRole !== "origin" || row.disabled !== 0 || row.localTables !== 12) throw new Error("Performance seeding requires its fully migrated private schema with every trigger enabled.");
}

/** Caller owns the guarded loopback database, schema marker and cleanup. No sessions are fabricated. */
export async function seedPerformanceDataset(pool: Database, options: PerformanceSeedOptions): Promise<PerformanceDatasetManifest> {
  const model = createPerformanceSeedModel(options);
  if (typeof options.passwordHash !== "string" || options.passwordHash.length < 32 || options.passwordHash.length > 1_024 || /[\p{C}]/u.test(options.passwordHash)) throw new Error("Supply a production-compatible synthetic credential hash.");
  const aborted = () => options.signal?.throwIfAborted();
  const progress: NonNullable<PerformanceSeedOptions["onProgress"]> = (value) => { aborted(); options.onProgress?.(value); };
  const transaction = async <Result>(operation: (client: PoolClient) => Promise<Result>): Promise<Result> => {
    aborted(); const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await assertScope(client, model.schema);
      // Exclude public fallback even if the caller's connection search path
      // contains it. A missing owned table must fail rather than use another.
      await client.query(`SET LOCAL search_path="${model.schema}",pg_catalog`);
      await client.query("SET LOCAL statement_timeout='10000ms'");
      await client.query("SET LOCAL lock_timeout='2000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout='15000ms'");
      const value = await operation(client); aborted(); await client.query("COMMIT"); return value;
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    finally { client.release(); }
  };
  await transaction(async (client) => {
    const existing = (await client.query<{ empty: boolean }>(`SELECT NOT EXISTS(SELECT 1 FROM "user") AND NOT EXISTS(SELECT 1 FROM conversation) AND NOT EXISTS(SELECT 1 FROM message) AS empty`)).rows[0];
    if (!existing?.empty) throw new Error("Performance seeding refuses to adopt a nonempty schema.");
  });
  for (let offset = 0; offset < model.counts.users; offset += model.batchSize) {
    const batch = Array.from({ length: Math.min(model.batchSize, model.counts.users - offset) }, (_, index) => model.actor(offset + index));
    await transaction(async (client) => {
      await client.query(`INSERT INTO "user"(id,name,email,"emailVerified",role)
        SELECT entry.id,'Synthetic performance member '||entry.number,entry.email,true,entry.role
        FROM unnest($1::text[],$2::int[],$3::text[],$4::text[]) entry(id,number,email,role)`, [batch.map((actor) => actor.userId), batch.map((actor) => actor.index), batch.map((actor) => actor.email), batch.map((actor) => actor.role)]);
      await client.query(`INSERT INTO account(id,"accountId","providerId","userId",password,"updatedAt")
        SELECT entry.id,entry.user_id,'credential',entry.user_id,$3,clock_timestamp()
        FROM unnest($1::text[],$2::text[]) entry(id,user_id)`, [batch.map((actor) => model.id("credential", actor.index)), batch.map((actor) => actor.userId), options.passwordHash]);
      await client.query(`INSERT INTO messaging_identity(id,"userId") SELECT * FROM unnest($1::uuid[],$2::text[])`, [batch.map((actor) => actor.identityId), batch.map((actor) => actor.userId)]);
      await client.query(`INSERT INTO messaging_profile("userId","ageCategory","tutorVerificationStatus","messagingStatus")
        SELECT entry.id,entry.age,CASE WHEN entry.role='tutor' THEN 'verified' ELSE 'unverified' END,entry.status
        FROM unnest($1::text[],$2::text[],$3::text[],$4::text[]) entry(id,age,role,status)`, [batch.map((actor) => actor.userId), batch.map((actor) => actor.age), batch.map((actor) => actor.role), batch.map((actor) => actor.messagingStatus)]);
      await client.query(`INSERT INTO account_presence_preference("userId","shareOnlinePresence","sendReadReceipts","browserNotificationsEnabled","emailNotificationsEnabled")
        SELECT entry.id,entry.eligible AND entry.number%3=0,entry.eligible AND entry.number%4=0,
          entry.eligible AND entry.number%7=0,entry.eligible AND entry.number%5=0
        FROM unnest($1::text[],$2::int[],$3::boolean[]) entry(id,number,eligible)`, [batch.map((actor) => actor.userId), batch.map((actor) => actor.index), batch.map((actor) => actor.age === "adult" && actor.messagingStatus === "enabled")]);
    });
    progress({ phase: "users", completed: offset + batch.length, total: model.counts.users });
  }
  for (let offset = 0; offset < model.counts.users; offset += model.batchSize) {
    const links = Array.from({ length: Math.min(model.batchSize, model.counts.users - offset) }, (_, index) => model.relationship(model.actor(offset + index))).filter((link) => link !== null);
    if (links.length) await transaction(async (client) => {
      await client.query(`INSERT INTO guardian_student(id,"guardianIdentityId","studentIdentityId",status,"verifiedAt")
        SELECT entry.id,entry.guardian,entry.child,'verified',clock_timestamp() FROM unnest($1::uuid[],$2::uuid[],$3::uuid[]) entry(id,guardian,child)`, [links.map((link) => model.id("relationship", link.child.index)), links.map((link) => link.guardian.identityId), links.map((link) => link.child.identityId)]);
    });
    progress({ phase: "relationships", completed: Math.min(offset + model.batchSize, model.counts.users), total: model.counts.users });
  }
  const insertWave = async (client: PoolClient, entries: readonly SeedConversation[], sequence: number) => {
    aborted();
    await client.query(`UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=ANY($1::uuid[])`, [entries.map((entry) => entry.id)]);
    await client.query(`INSERT INTO message(id,"conversationId","senderIdentityId",sequence,body)
      SELECT entry.id,entry.conversation,entry.sender,$4::bigint,'Synthetic TS-RT-014 message.' FROM unnest($1::uuid[],$2::uuid[],$3::uuid[]) entry(id,conversation,sender)`, [entries.map((entry) => model.id(`message:${entry.index}`, sequence)), entries.map((entry) => entry.id), entries.map((entry) => sequence % 2 ? entry.sender.identityId : entry.recipient.identityId), sequence]);
  };
  for (let offset = 0; offset < model.counts.conversations; offset += model.conversationBatchSize) {
    const batch = Array.from({ length: Math.min(model.conversationBatchSize, model.counts.conversations - offset) }, (_, index) => model.conversation(offset + index));
    await transaction(async (client) => {
      await client.query(`INSERT INTO conversation(id,subject,"conversationType","createdByIdentityId")
        SELECT entry.id,'Synthetic performance enquiry '||entry.number,entry.kind,entry.creator
        FROM unnest($1::uuid[],$2::int[],$3::text[],$4::uuid[]) entry(id,number,kind,creator)`, [batch.map((entry) => entry.id), batch.map((entry) => entry.index), batch.map((entry) => entry.guardian ? "supervised" : "direct"), batch.map((entry) => entry.sender.identityId)]);
      const participants = batch.flatMap((entry) => [{ id: entry.id, identity: entry.sender.identityId, kind: "member" }, { id: entry.id, identity: entry.recipient.identityId, kind: "member" }, ...(entry.guardian ? [{ id: entry.id, identity: entry.guardian.identityId, kind: "supervising_guardian" }] : [])]);
      await client.query(`INSERT INTO conversation_participant("conversationId","identityId","participantType") SELECT * FROM unnest($1::uuid[],$2::uuid[],$3::text[])`, [participants.map((entry) => entry.id), participants.map((entry) => entry.identity), participants.map((entry) => entry.kind)]);
      for (let sequence = 1; sequence <= Math.max(...batch.map((entry) => Math.min(10, entry.messages))); sequence++) await insertWave(client, batch.filter((entry) => entry.messages >= sequence), sequence);
      const ordinary = batch.filter((entry) => entry.index !== 0);
      if (ordinary.length) await client.query(`UPDATE conversation_participant participant SET "lastReadSequence"=entry.position,"archivedAt"=CASE WHEN entry.archived THEN clock_timestamp() ELSE NULL END
        FROM unnest($1::uuid[],$2::bigint[],$3::boolean[]) entry(id,position,archived) WHERE participant."conversationId"=entry.id`, [ordinary.map((entry) => entry.id), ordinary.map((entry) => entry.index % 4 === 0 ? 0 : entry.index % 4 === 1 ? Math.floor(entry.messages / 2) : entry.index % 4 === 2 ? entry.messages : Math.max(0, entry.messages - 1)), ordinary.map((entry) => entry.archived)]);
      const inactive = batch.filter((entry) => entry.status !== "active");
      if (inactive.length) await client.query(`UPDATE conversation target SET status=entry.status FROM unnest($1::uuid[],$2::text[]) entry(id,status) WHERE target.id=entry.id`, [inactive.map((entry) => entry.id), inactive.map((entry) => entry.status)]);
    });
    progress({ phase: "conversations", completed: offset + batch.length, total: model.counts.conversations });
  }
  const hot = model.conversation(0);
  for (let completed = Math.min(10, hot.messages); completed < hot.messages;) {
    const amount = Math.min(100, model.batchSize, hot.messages - completed);
    await transaction(async (client) => {
      await client.query("CREATE TEMP TABLE performance_hot_seed(conversation uuid,sender uuid,recipient uuid,amount integer,namespace text) ON COMMIT DROP");
      await client.query("INSERT INTO performance_hot_seed VALUES($1,$2,$3,$4,$5)", [hot.id, hot.sender.identityId, hot.recipient.identityId, amount, JSON.stringify([options.runId, options.seed, "hot-message"])]);
      // Allocate each sequence before its insert, preserving the real immutable
      // message guard, metadata, receipt and durable-recovery triggers.
      await client.query(`DO $performance_hot$ DECLARE fixture record; next_sequence bigint; digest text; BEGIN
        SELECT * INTO fixture FROM pg_temp.performance_hot_seed;
        FOR item IN 1..fixture.amount LOOP
          UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=fixture.conversation RETURNING "nextMessageSequence"-1 INTO next_sequence;
          digest:=md5(fixture.namespace||':'||next_sequence::text);
          INSERT INTO message(id,"conversationId","senderIdentityId",sequence,body)
            VALUES(overlay(overlay(digest placing '4' from 13 for 1) placing '8' from 17 for 1)::uuid,fixture.conversation,
              CASE WHEN next_sequence%2=1 THEN fixture.sender ELSE fixture.recipient END,next_sequence,'Synthetic TS-RT-014 message.');
        END LOOP;
      END $performance_hot$`);
    });
    completed += amount; progress({ phase: "hot-history", completed, total: hot.messages });
  }
  await transaction(async (client) => { await client.query(`INSERT INTO user_block("blockerIdentityId","blockedIdentityId") VALUES($1,$2)`, [model.actor(3).identityId, model.actor(2).identityId]); });
  progress({ phase: "verify", completed: 0, total: 1 });
  const verified = await transaction(async (client) => {
    const counts = (await client.query<{ users: number; conversations: number; messages: number; credentials: number; hot: number }>(`SELECT
      (SELECT count(*)::int FROM "user") AS users,(SELECT count(*)::int FROM conversation) AS conversations,
      (SELECT count(*)::int FROM message) AS messages,(SELECT count(*)::int FROM account WHERE "providerId"='credential') AS credentials,
      (SELECT count(*)::int FROM message WHERE "conversationId"=$1) AS hot`, [hot.id])).rows[0];
    assert.equal(counts.users, model.counts.users); assert.equal(counts.credentials, model.counts.users);
    assert.equal(counts.conversations, model.counts.conversations); assert.equal(counts.messages, model.counts.messages); assert.equal(counts.hot, hot.messages);
    const distribution = (await client.query<PerformanceDistribution>(`SELECT
      (SELECT count(*)::int FROM "user" WHERE role='tutor') AS tutors,
      (SELECT count(*)::int FROM "user" u JOIN messaging_profile p ON p."userId"=u.id WHERE u.role='student' AND p."ageCategory"='adult') AS "adultStudents",
      (SELECT count(*)::int FROM messaging_profile WHERE "ageCategory"='under_18') AS "minorStudents",
      (SELECT count(*)::int FROM "user" WHERE role='parent_guardian') AS guardians,
      (SELECT count(*)::int FROM messaging_identity i WHERE NOT EXISTS(SELECT 1 FROM conversation_participant p WHERE p."identityId"=i.id)) AS "usersWithoutConversations",
      (SELECT count(*)::int FROM conversation WHERE status='active') AS "activeConversations",
      (SELECT count(*)::int FROM conversation WHERE status='closed') AS "closedConversations",
      (SELECT count(*)::int FROM conversation WHERE status='restricted') AS "restrictedConversations",
      (SELECT count(*)::int FROM conversation WHERE "conversationType"='supervised') AS "supervisedConversations",
      (SELECT count(*)::int FROM conversation_participant p JOIN message m ON m."conversationId"=p."conversationId" AND m.sequence>p."lastReadSequence" AND m."senderIdentityId"<>p."identityId") AS "privatelyUnreadMessages",
      (SELECT count(*)::int FROM account_presence_preference WHERE "shareOnlinePresence") AS "presenceEnabled",
      (SELECT count(*)::int FROM account_presence_preference WHERE "sendReadReceipts") AS "readSharingEnabled",
      (SELECT count(*)::int FROM account_presence_preference WHERE "browserNotificationsEnabled") AS "pushEnabled",
      (SELECT count(*)::int FROM account_presence_preference WHERE "emailNotificationsEnabled") AS "emailEnabled"`)).rows[0];
    const hotRows = await client.query<{ id: string }>(`SELECT c.id FROM conversation c JOIN conversation_participant p ON p."conversationId"=c.id
      WHERE p."identityId"=$1 AND c.status='active' AND c."conversationType"='direct' ORDER BY c.id LIMIT 500`, [hot.sender.identityId]);
    return { distribution, hotIds: hotRows.rows.map((row) => row.id) };
  });
  progress({ phase: "verify", completed: 1, total: 1 });
  return { schema: model.schema, runId: options.runId, profile: options.profile, seed: options.seed, counts: model.counts,
    actors: model.actors, pairs: model.pairs,
    hotConversation: { id: hot.id, messageCount: hot.messages, senderUserId: hot.sender.userId, recipientUserId: hot.recipient.userId },
    hotRecipient: { userId: hot.sender.userId, identityId: hot.sender.identityId, conversationIds: verified.hotIds },
    controls: { outsider: model.actor(4), restricted: model.actor(5), minor: model.actor(6), guardian: model.actor(7), blockedPair: model.pair(model.conversation(2)), supervisedConversationId: model.conversation(1).id },
    distribution: verified.distribution };
}
