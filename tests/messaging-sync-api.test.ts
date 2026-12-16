import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingSyncCursorCodec } from "../src/lib/messaging/sync-cursor.js";
import { createMessagingApi, type MessagingApiService } from "../src/lib/messaging/api.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { createMessagingViews, type MessagingRateAction } from "../src/lib/messaging/views.js";
import { MessagingError } from "../src/lib/messaging/types.js";
import { isMessagingSyncResponse, messagingSyncCursorHeader } from "../shared/messaging-sync.js";

const identity = { userId: "private-user", sessionId: "private-session" };
const secret = randomBytes(32).toString("hex");
const origin = "http://localhost:3000";
const request = (suffix = "", headers: Record<string, string> = {}, method = "GET") => new Request(`${origin}/api/messaging/sync${suffix}`, { method, headers });

test("recovery cursors round-trip bigint positions, fixed upper bounds and unpredictable encryption", () => {
  const codec = createMessagingSyncCursorCodec(secret);
  for (const position of [0n, 1n, 9_007_199_254_740_993n, 9_223_372_036_854_775_807n]) {
    for (const upper of [null, position]) {
      const cursor = codec.encode(identity, { position, upper });
      assert.deepEqual(codec.decode(identity, cursor), { position, upper });
      assert.notEqual(codec.encode(identity, { position, upper }), cursor);
      assert.doesNotMatch(cursor, /private-user|private-session/);
      assert.doesNotMatch(Buffer.from(cursor.slice(3), "base64url").toString(), /private-user|private-session|position/);
    }
  }
  assert.throws(() => codec.encode(identity, { position: -1n, upper: null }));
  assert.throws(() => codec.encode(identity, { position: 10n, upper: 9n }));
  assert.throws(() => codec.encode(identity, { position: 9_223_372_036_854_775_808n, upper: null }));
  assert.throws(() => createMessagingSyncCursorCodec("short"));
  const timed = { position: BigInt(7), upper: null, recheckAt: BigInt("1800000000000") };
  assert.deepEqual(codec.decode(identity, codec.encode(identity, timed)), timed);
  assert.throws(() => codec.encode(identity, { ...timed, recheckAt: BigInt(-1) }));
});

test("every encrypted cursor component and identity binding fails closed on tampering", () => {
  const codec = createMessagingSyncCursorCodec(secret);
  const token = codec.encode(identity, { position: 7n, upper: 12n });
  assert.equal(codec.decode({ ...identity, userId: "other" }, token), null);
  assert.equal(codec.decode({ ...identity, sessionId: "other" }, token), null);
  assert.equal(createMessagingSyncCursorCodec(randomBytes(32).toString("hex")).decode(identity, token), null);
  const bytes = Buffer.from(token.slice(3), "base64url");
  for (let index = 0; index < bytes.length; index++) {
    const changed = Buffer.from(bytes); changed[index] ^= 1;
    assert.equal(codec.decode(identity, `v1.${changed.toString("base64url")}`), null);
  }
  for (const input of ["", "v2." + token.slice(3), token + "=", token + ".", token.slice(0, -4), "v1." + "A".repeat(2001), "v1.not-json", JSON.stringify({ position: "7" })]) assert.equal(codec.decode(identity, input), null);
});

test("the shared sync response validator rejects private fields, malformed identifiers and unsafe page flags", () => {
  const base = { version: 1, nextCursor: "v1.opaque", hasMore: false, requiresFullSync: false, changes: [] };
  assert(isMessagingSyncResponse(base));
  assert(isMessagingSyncResponse({ ...base, version: 2 }));
  assert(isMessagingSyncResponse({ ...base, changes: [{ type: "conversation.changed", conversationId: randomUUID() }, { type: "conversation.changed", conversationId: null }] }));
  const invalid: unknown[] = [null, [], { ...base, userId: identity.userId }, { ...base, nextCursor: "" }, { ...base, nextCursor: " ".repeat(20) }, { ...base, version: 3 }, { ...base, hasMore: "true" }, { ...base, changes: new Array(201).fill({ type: "conversation.changed", conversationId: null }) }, { ...base, changes: [{ type: "message.created", conversationId: randomUUID() }] }, { ...base, changes: [{ type: "conversation.changed", conversationId: "private" }] }, { ...base, changes: [{ type: "conversation.changed", conversationId: null, body: "private" }] }, { ...base, requiresFullSync: true, hasMore: true }, { ...base, requiresFullSync: true, changes: [{ type: "conversation.changed", conversationId: null }] }];
  for (const value of invalid) assert.equal(isMessagingSyncResponse(value), false);
});

async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: identity.userId }, session: { id: identity.sessionId } }))(new Headers());
  const pool = { async connect(): Promise<never> { throw new Error("No persistence expected in this guard fixture."); } };
  const calls: { action: MessagingRateAction; limit: number }[] = [];
  const pages: unknown[] = [];
  const response = { version: 1 as const, nextCursor: "v1.opaque", hasMore: false, requiresFullSync: true, changes: [] };
  const service: MessagingApiService = {
    actor, repository: createMessagingRepository(pool),
    views: { ...createMessagingViews(pool), async rateLimit(_actor, action, limit) { calls.push({ action, limit }); return { allowed: true, retryAfter: 60 }; } },
    recovery: { async read(_actor, input) { assert.equal(_actor, actor); pages.push(input); return response; } },
  };
  const api = createMessagingApi({ getService: async () => service, trustedOrigins: () => [origin] });
  return { api, service, calls, pages, response };
}

test("sync accepts only a private cursor header and a bounded page size in its independent rate bucket", async () => {
  const f = await fixture();
  const initial = await f.api.sync(request());
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get("Cache-Control"), "no-store");
  assert.equal(initial.headers.get("Vary"), "Cookie");
  assert.deepEqual(await initial.json(), f.response);
  assert.deepEqual(f.pages, [{ limit: 100 }]);
  const resumed = await f.api.sync(request("?limit=200", { [messagingSyncCursorHeader]: "v1.opaque" }));
  assert.equal(resumed.status, 200);
  assert.deepEqual(f.pages[1], { limit: 200, cursor: "v1.opaque" });
  assert.deepEqual(f.calls, [{ action: "sync", limit: 120 }, { action: "sync", limit: 120 }]);
  for (const suffix of ["?cursor=private", "?userId=private", "?limit=201", "?limit=0", "?limit=-1", "?limit=1.5", "?limit=1&limit=2", "?since=1"]) assert.equal((await f.api.sync(request(suffix))).status, 400);
  for (const value of ["", "a".repeat(2049)]) assert.equal((await f.api.sync(request("", { [messagingSyncCursorHeader]: value }))).status, 400);
  assert.equal(f.pages.length, 2);
  assert.equal((await f.api.sync(request("", {}, "POST"))).status, 405);
});

test("sync requires current authentication and expected account/session ownership before reading metadata", async () => {
  const f = await fixture();
  assert.equal((await f.api.sync(request("", { "Sec-Fetch-Site": "cross-site" }))).status, 403);
  const mismatched: Record<string, string>[] = [{ "X-Messaging-Expected-User": "other", "X-Messaging-Expected-Session": identity.sessionId }, { "X-Messaging-Expected-User": identity.userId }, { "X-Messaging-Expected-User": identity.userId, "X-Messaging-Expected-Session": "other" }];
  for (const headers of mismatched) assert.equal((await f.api.sync(request("", headers))).status, 401);
  assert.equal(f.pages.length, 0);
  for (const error of [new MessagingError("AUTHENTICATION_REQUIRED"), new MessagingError("NOT_AUTHORIZED"), new Error("private database body")]) {
    const api = createMessagingApi({ getService: async () => { throw error; }, trustedOrigins: () => [origin] });
    const response = await api.sync(request());
    assert.equal(response.status, error instanceof MessagingError ? error.code === "AUTHENTICATION_REQUIRED" ? 401 : 404 : 503);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.doesNotMatch(await response.text(), /private database body|private-user|private-session/);
  }
});

test("sync rate exhaustion returns Retry-After without touching journal pages or other buckets", async () => {
  const f = await fixture();
  const api = createMessagingApi({ getService: async () => ({ ...f.service, views: { ...f.service.views, async rateLimit(_actor, action) { assert.equal(action, "sync"); return { allowed: false, retryAfter: 37 }; } } }), trustedOrigins: () => [origin] });
  const response = await api.sync(request());
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "37");
  assert.equal(f.pages.length, 0);
});
