import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { localChatAccounts, localChatFixtureUuid, localChatRooms, validateLocalChatSeedEnvironment } from "../scripts/lib/local-chat-room-fixture.js";
import { validateRoomUuid } from "../src/lib/chat-rooms/validation.js";

const base = { CHAT_SEED_DATABASE_URL: "postgresql://local:temporary@127.0.0.1:55441/tutorseekers_chat_development", CHAT_SEED_PASSWORD: randomBytes(24).toString("hex") };
test("chat seed requires the explicit separate development URL and a private supplied password", () => {
  assert.equal(validateLocalChatSeedEnvironment(base).connectionString, base.CHAT_SEED_DATABASE_URL);
  assert.throws(() => validateLocalChatSeedEnvironment({ DATABASE_URL: base.CHAT_SEED_DATABASE_URL }));
  for (const password of ["", "short", "x".repeat(129)]) assert.throws(() => validateLocalChatSeedEnvironment({ ...base, CHAT_SEED_PASSWORD: password }));
});
for (const [label, changes] of [
  ["production", { NODE_ENV: "production" }], ["Railway", { RAILWAY_PROJECT_ID: "fixture" }],
  ["remote", { CHAT_SEED_DATABASE_URL: "postgresql://local:private@remote.example:5432/tutorseekers_chat_development" }],
  ["lookalike", { CHAT_SEED_DATABASE_URL: "postgresql://local:private@127.0.0.1.remote.example:5432/tutorseekers_chat_development" }],
  ["ordinary app database", { CHAT_SEED_DATABASE_URL: "postgresql://local:private@127.0.0.1:5432/tutorseekers" }],
  ["test database", { CHAT_SEED_DATABASE_URL: "postgresql://local:private@127.0.0.1:5432/tutorseekers_chat_test" }],
  ["missing port", { CHAT_SEED_DATABASE_URL: "postgresql://local:private@127.0.0.1/tutorseekers_chat_development" }],
  ["host override", { CHAT_SEED_DATABASE_URL: `${base.CHAT_SEED_DATABASE_URL}?host=remote.example` }],
  ["database override", { CHAT_SEED_DATABASE_URL: `${base.CHAT_SEED_DATABASE_URL}?database=tutorseekers` }],
  ["fragment", { CHAT_SEED_DATABASE_URL: `${base.CHAT_SEED_DATABASE_URL}#private` }],
] as const) test(`chat seed rejects ${label} without echoing configuration`, () => {
  assert.throws(() => validateLocalChatSeedEnvironment({ ...base, ...changes }), (error: unknown) => error instanceof Error && !error.message.includes(base.CHAT_SEED_PASSWORD) && !error.message.includes("remote.example"));
});
test("chat fixture includes six named platform rooms and eight explicit lifecycle examples", () => {
  assert.deepEqual(localChatRooms.filter(room => room.ownership === "platform").map(room => room.name), ["General Chat", "Mathematics", "Science", "English", "Exam Preparation", "Tutors' Lounge"]);
  assert.equal(localChatRooms.length, 14); assert.equal(new Set(localChatRooms.map(room => room.key)).size, 14);
  assert.equal(localChatRooms.find(room => room.key === "lounge")?.audience, "verified_tutors");
  assert.equal(localChatRooms.find(room => room.key === "capacity")?.maxMembers, 2);
  assert(localChatRooms.some(room => room.status === "locked")); assert(localChatRooms.some(room => room.status === "archived")); assert(localChatRooms.some(room => room.status === "suspended"));
  assert(localChatRooms.some(room => room.visibility === "approval_required")); assert(localChatRooms.some(room => room.visibility === "private")); assert(localChatRooms.some(room => room.owner === "revokedTutor"));
});
test("chat fixture accounts are separate synthetic identities with deterministic valid identifiers", () => {
  assert.equal(localChatAccounts.length, 5); assert.equal(new Set(localChatAccounts.map(account => account.email)).size, 5);
  for (const account of localChatAccounts) {
    assert(account.email.endsWith("@example.test")); assert(account.email.startsWith("ts-chat-001."));
    const id = localChatFixtureUuid(`account:${account.key}`); assert.equal(validateRoomUuid(id), id); assert.equal(localChatFixtureUuid(`account:${account.key}`), id);
  }
  assert.notEqual(localChatFixtureUuid("room:a"), localChatFixtureUuid("room:b"));
});
