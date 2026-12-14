import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseRealtimeEvent } from "../shared/realtime/database-event-types";
import { databaseEventPayloadBytes, maximumDatabaseEventBytes, parseDatabaseRealtimeNotification, realtimeNotificationChannel, validateDatabaseRealtimeEvent } from "../shared/realtime/database-events";

const envelope = { version: 1 as const, eventId: "538c3fd2-9ced-49c4-9516-ad62471f11aa", occurredAt: "2026-12-14T12:34:56.789Z" };
const sessionEvent = { ...envelope, type: "session.revoked" as const, sessionId: "trusted-session" };
const userEvent = { ...envelope, type: "user.access_changed" as const, userId: "trusted-user" };
const parse = (value: unknown) => parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(value));

test("database event contracts retain the minimal production access invalidation envelopes", () => {
  for (const event of [sessionEvent, userEvent]) {
    assert.deepEqual(parse(event), { ok: true, event });
    const validated = validateDatabaseRealtimeEvent(event);
    assert.deepEqual(validated, event);
    assert(Object.isFrozen(validated));
    assert.notEqual(validated, event);
  }
  assert.equal(realtimeNotificationChannel, "tutorseekers_realtime");
  assert.equal(maximumDatabaseEventBytes, 2048);
});

test("database invalidation identifiers preserve existing opaque room identity semantics", () => {
  for (const sessionId of ["id", "a".repeat(512), "scope:member/ß.42", "账户_会话", "id-._:()[]"]) {
    const result = parse({ ...sessionEvent, sessionId });
    assert(result.ok);
    assert.equal(result.event.type, "session.revoked");
    if (result.event.type === "session.revoked") assert.equal(result.event.sessionId, sessionId);
  }
  for (const value of [undefined, null, 8, {}, [], "", "a".repeat(513), "has space", " leading", "trailing ", "line\nbreak", "\u0000", "has\u200bzero-width", "\ud800"]) {
    assert.deepEqual(parse({ ...sessionEvent, sessionId: value }), { ok: false, reason: "invalid_event" });
    assert.deepEqual(parse({ ...userEvent, userId: value }), { ok: false, reason: "invalid_event" });
  }
});

test("the notification parser rejects absent and unexpected channels before parsing", () => {
  for (const channel of [undefined, null, 1, "", "another_channel", `${realtimeNotificationChannel}_suffix`]) {
    assert.deepEqual(parseDatabaseRealtimeNotification(channel, JSON.stringify(sessionEvent)), { ok: false, reason: "unexpected_channel" });
  }
});

test("the notification parser rejects empty payloads and malformed JSON safely", () => {
  for (const payload of [undefined, null, "", 1, {}]) {
    assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, payload), { ok: false, reason: "empty_payload" });
  }
  for (const payload of [" ", "{", "not JSON", '{"version":', "\u0000"]) {
    assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, payload), { ok: false, reason: "invalid_json" });
  }
});

test("notification size is bounded in UTF-8 bytes before JSON parsing", () => {
  assert.equal(databaseEventPayloadBytes("a"), 1);
  assert.equal(databaseEventPayloadBytes("界"), 3);
  assert.equal(databaseEventPayloadBytes("🚀"), 4);
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, "a".repeat(2048)), { ok: false, reason: "invalid_json" });
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, "a".repeat(2049)), { ok: false, reason: "oversized_payload" });
  const multibyte = JSON.stringify({ ...sessionEvent, sessionId: "界".repeat(700) });
  assert(multibyte.length < 2048);
  assert(databaseEventPayloadBytes(multibyte) > 2048);
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, multibyte), { ok: false, reason: "oversized_payload" });
});

test("unsupported contract versions and event types have sanitized rejection categories", () => {
  for (const version of [0, 2, "1", null, {}, []]) assert.deepEqual(parse({ ...sessionEvent, version }), { ok: false, reason: "unsupported_version" });
  for (const type of ["lesson.unapproved", "system:ping", "disconnectUser", "constructor", "__proto__", "", null, 3]) {
    assert.deepEqual(parse({ ...sessionEvent, type }), { ok: false, reason: "unsupported_type" });
  }
});

test("database contracts reject non-object structures and missing fields", () => {
  for (const value of [null, true, 1, "session.revoked", [], [sessionEvent], {}]) assert.deepEqual(parse(value), { ok: false, reason: "invalid_event" });
  for (const key of Object.keys(sessionEvent)) {
    const candidate: Record<string, unknown> = { ...sessionEvent };
    delete candidate[key];
    assert.deepEqual(parse(candidate), { ok: false, reason: "invalid_event" });
  }
});

test("only valid UUID event identifiers are accepted", () => {
  for (const eventId of [null, 1, {}, "", "not-a-uuid", "00000000-0000-0000-0000-000000000000", "538c3fd2-9ced-49c4-7516-ad62471f11aa", "538c3fd29ced49c49516ad62471f11aa"]) {
    assert.deepEqual(parse({ ...sessionEvent, eventId }), { ok: false, reason: "invalid_event" });
  }
  assert.equal(parse({ ...sessionEvent, eventId: envelope.eventId.toUpperCase() }).ok, true);
});

test("timestamps require a real canonical UTC instant with millisecond precision", () => {
  for (const occurredAt of [null, 42, "", "2026-02-30T00:00:00.000Z", "2026-12-14", "2026-12-14T12:34:56Z", "2026-12-14T12:34:56.789+00:00", "2026-12-14T12:34:56.789z", "2026-12-14T25:34:56.789Z", "2026-12-14T12:34:56.789Z "]) {
    assert.deepEqual(parse({ ...sessionEvent, occurredAt }), { ok: false, reason: "invalid_event" });
  }
  assert.equal(parse({ ...sessionEvent, occurredAt: "2024-02-29T00:00:00.000Z" }).ok, true);
});

test("sensitive fields, routing instructions and arbitrary payload properties are rejected", () => {
  for (const key of ["ticket", "token", "sessionToken", "cookie", "email", "name", "role", "room", "recipients", "event", "payload", "handler", "toJSON", "userId", "constructor", "__proto__"]) {
    const result = parse({ ...sessionEvent, [key]: "private-value-must-not-escape" });
    assert.deepEqual(result, { ok: false, reason: "invalid_event" });
    assert(!JSON.stringify(result).includes("private-value-must-not-escape"));
  }
  assert.deepEqual(parse({ ...userEvent, sessionId: "another-session" }), { ok: false, reason: "invalid_event" });
});

test("runtime validation rejects inherited and hidden properties and returns an isolated copy", () => {
  const inherited: unknown = Object.create(sessionEvent);
  assert.equal(validateDatabaseRealtimeEvent(inherited), null);
  assert.equal(validateDatabaseRealtimeEvent(Object.assign(new Date(), sessionEvent)), null);
  assert.equal(validateDatabaseRealtimeEvent({ ...sessionEvent, [Symbol("secret")]: "hidden" }), null);
  assert.equal(validateDatabaseRealtimeEvent(Object.defineProperty({ ...sessionEvent }, "secret", { value: "hidden" })), null);
  const candidate = { ...sessionEvent };
  const validated = validateDatabaseRealtimeEvent(candidate);
  candidate.sessionId = "new-session";
  assert.deepEqual(validated, sessionEvent);
});

test("malformed notifications do not poison subsequent valid events or log raw data", () => {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const logs: unknown[][] = [];
  console.log = (...args: unknown[]) => { logs.push(args); };
  console.warn = (...args: unknown[]) => { logs.push(args); };
  console.error = (...args: unknown[]) => { logs.push(args); };
  try {
    for (let index = 0; index < 1000; index++) parse({ private: "sensitive-content" });
    assert.deepEqual(parse(sessionEvent), { ok: true, event: sessionEvent });
    assert.deepEqual(logs, []);
  } finally { Object.assign(console, original); }
});

function assertEventContract(event: DatabaseRealtimeEvent) {
  if (event.type === "session.revoked") {
    const id: string = event.sessionId;
    void id;
    // @ts-expect-error Session invalidations cannot supply a user routing target.
    void event.userId;
  } else if (event.type === "user.access_changed") {
    const id: string = event.userId;
    void id;
    // @ts-expect-error User invalidations cannot supply a session routing target.
    void event.sessionId;
  }
  // @ts-expect-error A messaging signal cannot carry arbitrary user routing fields.
  const speculative: DatabaseRealtimeEvent = { ...envelope, type: "message.created", userId: "target" };
  void speculative;
}
void assertEventContract;
