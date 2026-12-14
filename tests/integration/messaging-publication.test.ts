import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client, type Pool, type PoolClient } from "pg";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { MessagingError } from "../../src/lib/messaging/types.js";
import type { DatabaseRealtimeEvent } from "../../shared/realtime/database-event-types.js";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../../shared/realtime/database-events.js";
import { messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../messaging-test-helpers.js";

test("message persistence and read updates publish committed minimal signals exactly when state advances", async (t) => {
  const environment = await messagingFixture(t);
  const student = await seedMessagingMember(environment.pool);
  const tutor = await seedMessagingMember(environment.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await messagingActorFor(student);
  const tutorActor = await messagingActorFor(tutor);
  const repository = createMessagingRepository(environment.pool);
  const received: DatabaseRealtimeEvent[] = [];
  const listener = new Client({ connectionString: environment.connectionString, connectionTimeoutMillis: 2_000 });
  listener.on("error", () => undefined);
  listener.on("notification", (message) => {
    const event = parseDatabaseRealtimeNotification(message.channel, message.payload);
    if (event.ok) received.push(event.event);
  });
  await listener.connect();
  try {
    await listener.query(`LISTEN ${realtimeNotificationChannel}`);
    const clientMessageId = randomUUID();
    const input = { tutorUserId: tutor.userId, subject: "Fictional publication fixture", initialMessage: "An equation: 3 < 5", clientMessageId };
    const initial = await repository.createConversation(actor, input);
    const relevant = () => received.filter((event) => "conversationId" in event && event.conversationId === initial.conversation.id);
    await waitForMessagingCondition(() => relevant().length === 1, "The committed initial message signal was not delivered.");
    assert.equal(relevant()[0].type, "message.created");
    assert.equal("body" in relevant()[0], false);
    assert.equal("subject" in relevant()[0], false);
    await repository.createConversation(actor, input);
    const replyKey = randomUUID();
    const reply = await repository.sendMessage(tutorActor, { conversationId: initial.conversation.id, body: "A persisted reply", clientMessageId: replyKey });
    await repository.sendMessage(tutorActor, { conversationId: initial.conversation.id, body: "A persisted reply", clientMessageId: replyKey });
    await waitForMessagingCondition(() => relevant().length === 2, "The committed reply signal was not delivered.");
    assert.equal(await repository.advanceReadPosition(actor, { conversationId: initial.conversation.id, sequence: reply.message.sequence }), reply.message.sequence);
    await waitForMessagingCondition(() => relevant().length === 3, "The advancing read signal was not delivered.");
    await repository.advanceReadPosition(actor, { conversationId: initial.conversation.id, sequence: "1" });
    await repository.advanceReadPosition(actor, { conversationId: initial.conversation.id, sequence: reply.message.sequence });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(relevant().length, 3, "Idempotent writes and unchanged read cursors must not duplicate signals.");
    const read = relevant().find((event) => event.type === "message.read");
    assert(read?.type === "message.read");
    assert.equal(read.userId, student.userId);
    assert.equal(read.sequence, "2");
  } finally { await listener.end(); }
});

test("a notification publishing failure rolls back the real conversation, message and allocation transaction", async (t) => {
  const { pool } = await messagingFixture(t);
  const student = await seedMessagingMember(pool);
  const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await messagingActorFor(student);
  let rejectPublication = true;
  const wrapped = new Proxy(pool, {
    get(target, property) {
      if (property === "connect") return async () => {
        const connection = await target.connect();
        return new Proxy(connection, {
          get(client: PoolClient, field) {
            if (field === "query") return (sql: string, values?: unknown[]) => {
              if (rejectPublication && sql.startsWith("SELECT pg_catalog.pg_notify")) return Promise.reject(new Error("Controlled private publication failure"));
              return client.query(sql, values);
            };
            if (field === "release") return client.release.bind(client);
            return Reflect.get(client, field);
          },
        });
      };
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Pool;
  const repository = createMessagingRepository(wrapped);
  const input = { tutorUserId: tutor.userId, subject: "Rollback fixture", initialMessage: "This first attempt must not commit", clientMessageId: randomUUID() };
  await assert.rejects(repository.createConversation(actor, input), (error: unknown) => error instanceof MessagingError && error.code === "UNAVAILABLE" && !error.message.includes("private"));
  const counts = (await pool.query<{ conversations: string; messages: string }>("SELECT (SELECT count(*)::text FROM conversation) AS conversations,(SELECT count(*)::text FROM message) AS messages")).rows[0];
  assert.deepEqual(counts, { conversations: "0", messages: "0" });
  rejectPublication = false;
  const created = await repository.createConversation(actor, input);
  rejectPublication = true;
  await assert.rejects(repository.sendMessage(actor, { conversationId: created.conversation.id, body: "Failed reply", clientMessageId: randomUUID() }), MessagingError);
  const metadata = (await pool.query<{ next: string; messages: string }>('SELECT "nextMessageSequence"::text AS next,(SELECT count(*)::text FROM message WHERE "conversationId"=$1) AS messages FROM conversation WHERE id=$1', [created.conversation.id])).rows[0];
  assert.deepEqual(metadata, { next: "2", messages: "1" });
});
