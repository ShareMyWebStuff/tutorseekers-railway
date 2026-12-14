import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "pg";
import type { DatabaseRealtimeEventInput } from "../shared/realtime/database-event-types";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../shared/realtime/database-events";
import { createDatabaseRealtimeEvent, publishRealtimeEvent } from "../shared/server/realtime-event-publisher";

test("supported event creation generates unique identifiers and valid UTC timestamps", () => {
  const ids = new Set<string>();
  for (let index = 0; index < 100; index++) {
    for (const input of [{ type: "session.revoked", sessionId: "a-session" }, { type: "user.access_changed", userId: "a-user" }] as const) {
      const event = createDatabaseRealtimeEvent(input);
      assert.equal(event.version, 1);
      assert.equal(event.type, input.type);
      assert.equal(ids.has(event.eventId), false);
      ids.add(event.eventId);
      assert.match(event.eventId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(new Date(event.occurredAt).toISOString(), event.occurredAt);
      assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(event)), { ok: true, event });
    }
  }
  assert.equal(ids.size, 200);
});

test("publisher accepts explicit valid envelope metadata without rewriting opaque identifiers", async () => {
  const input = { version: 1 as const, eventId: "48538061-b8c0-43fb-a355-ed8269de8671", occurredAt: "2026-12-14T00:00:00.000Z", type: "session.revoked" as const, sessionId: "opaque/id:ß" };
  const queries: { sql: string; values: unknown[] }[] = [];
  const event = await publishRealtimeEvent({ query: async (sql, values) => { queries.push({ sql, values }); } }, input);
  assert.deepEqual(event, input);
  assert.deepEqual(queries, [{ sql: "SELECT pg_catalog.pg_notify($1, $2)", values: [realtimeNotificationChannel, JSON.stringify(input)] }]);
});

test("publisher uses only the supplied transaction client and a parameterized fixed channel", async () => {
  const statements: string[] = [];
  const bindings: unknown[][] = [];
  const client = { query: async (text: string, values: unknown[]) => { statements.push(text); bindings.push(values); return { rows: [] }; } };
  const event = await publishRealtimeEvent(client, { type: "user.access_changed", userId: "opaque');SELECT/*id*/" });
  assert.deepEqual(statements, ["SELECT pg_catalog.pg_notify($1, $2)"]);
  assert.equal(bindings[0][0], realtimeNotificationChannel);
  assert.deepEqual(parseDatabaseRealtimeNotification(bindings[0][0], bindings[0][1]), { ok: true, event });
  assert(!statements[0].includes("opaque"));
});

test("invalid and oversized runtime inputs fail before any database work and do not echo private values", async () => {
  let calls = 0;
  const client = { query: async () => { calls++; } };
  for (const input of [null, [], {}, { type: "message.created", userId: "target" }, { type: "session.revoked", sessionId: "" },
    { type: "session.revoked", sessionId: "界".repeat(900) }, { type: "session.revoked", sessionId: "valid", eventId: "private-token" },
    { type: "session.revoked", sessionId: "valid", occurredAt: "invalid-private-value" }, { type: "session.revoked", sessionId: "valid", version: 2 },
    { type: "session.revoked", sessionId: "valid", channel: "private-other-channel" }, { type: "user.access_changed", userId: "valid", role: "admin" },
    { type: "session.revoked", sessionId: "valid", token: "private-token" }, { type: "session.revoked", sessionId: "valid", userId: "another-user" },
    Object.defineProperty({ type: "session.revoked", sessionId: "valid" }, "secret", { value: "private-value" }),
    Object.assign(new Date(), { type: "session.revoked", sessionId: "valid" }),
  ]) {
    await assert.rejects(publishRealtimeEvent(client, input as DatabaseRealtimeEventInput), (error: unknown) => {
      assert(error instanceof Error);
      assert.equal(error.message, "Invalid realtime database event.");
      assert.doesNotMatch(error.message, /private|other-channel|admin/);
      return true;
    });
  }
  assert.equal(calls, 0);
});

test("publisher propagates database errors without managing the caller's transaction", async () => {
  const failure = new Error("synthetic database failure");
  const statements: string[] = [];
  const client = { query: async (sql: string) => { statements.push(sql); throw failure; } };
  await assert.rejects(publishRealtimeEvent(client, { type: "session.revoked", sessionId: "valid" }), (error: unknown) => error === failure);
  assert.deepEqual(statements, ["SELECT pg_catalog.pg_notify($1, $2)"]);
});

function assertTypedPublisher(client: PoolClient) {
  void publishRealtimeEvent(client, { type: "session.revoked", sessionId: "valid" });
  void publishRealtimeEvent(client, { type: "user.access_changed", userId: "valid" });
  // @ts-expect-error A revoked session requires its internal session identifier.
  void publishRealtimeEvent(client, { type: "session.revoked", userId: "other" });
  // @ts-expect-error Application code cannot select an arbitrary PostgreSQL channel.
  void publishRealtimeEvent(client, { type: "session.revoked", sessionId: "valid", channel: "other" });
  // @ts-expect-error Message signals require their explicit identifiers, never arbitrary routing fields.
  void publishRealtimeEvent(client, { type: "message.created", userId: "valid" });
}
void assertTypedPublisher;
