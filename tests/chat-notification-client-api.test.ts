import assert from "node:assert/strict";
import { test } from "node:test";
import { createGroupNotificationApi } from "../src/lib/chat-rooms/client/notification-api";
import { MessagingClientError } from "../src/lib/messaging/client/errors";

const identity = { userId: "fictional-reader", sessionId: "fictional-session" };
const roomId = "11111111-1111-4111-8111-111111111111", another = "22222222-2222-4222-8222-222222222222";
const preferences = { enabled: true, sound: false, content: "generic" as const, revision: "0", serverNow: "2026-12-19T12:00:00.000Z" };
const room = { roomId, mode: "inherit", muteUntil: null, muted: false, revision: "0", context: "opaque-authorised-membership-context", serverNow: preferences.serverNow };
test("group preference requests bind expected account/session and private uncached JSON", async () => {
  const calls: { input: string; init?: RequestInit }[] = [];
  const api = createGroupNotificationApi(identity, (async (input, init) => { calls.push({ input: String(input), init }); return Response.json({ ok: true, preferences }); }) as typeof fetch);
  await api.get(new AbortController().signal); await api.update(preferences, new AbortController().signal);
  assert.equal(calls[0].input, "/api/chat-rooms/notifications/preferences");
  for (const call of calls) { const headers = new Headers(call.init?.headers); assert.equal(headers.get("X-Messaging-Expected-User"), identity.userId); assert.equal(headers.get("X-Messaging-Expected-Session"), identity.sessionId); assert.equal(call.init?.credentials, "same-origin"); assert.equal(call.init?.cache, "no-store"); }
  assert.equal(calls[1].init?.method, "PATCH");
});
test("room preferences carry the original admission context on mutations", async () => {
  let call: RequestInit | undefined;
  const api = createGroupNotificationApi(identity, (async (_input, init) => { call = init; return Response.json({ ok: true, preferences: room }); }) as typeof fetch);
  await api.room(roomId, new AbortController().signal, { revision: "0", mode: "muted", muteFor: 3600 }, room.context);
  assert.equal(new Headers(call?.headers).get("X-Chat-Context"), room.context); assert.deepEqual(JSON.parse(String(call?.body)), { revision: "0", mode: "muted", muteFor: 3600 });
});
test("batched room responses reject unrequested rooms, duplicates and malformed values", async () => {
  for (const rooms of [[{ ...room, roomId: another }], [room, room], [{ ...room, unexpected: true }]]) {
    const api = createGroupNotificationApi(identity, (async () => Response.json({ ok: true, rooms })) as typeof fetch);
    await assert.rejects(api.rooms([roomId, another].slice(0, rooms.length), new AbortController().signal), error => error instanceof MessagingClientError && error.status === 503);
  }
});
test("malformed preferences and unexpected account authority fail closed", async () => {
  for (const response of [() => Response.json({ ok: true, preferences: { ...preferences, owner: "other-user" } }), () => Response.json({ ok: false }, { status: 401 })]) {
    const api = createGroupNotificationApi(identity, (async () => response()) as typeof fetch); await assert.rejects(api.get(new AbortController().signal), MessagingClientError);
  }
});
test("already cancelled requests never invoke transport", async () => {
  let calls = 0; const api = createGroupNotificationApi(identity, (async () => { calls++; return Response.json({ ok: true, preferences }); }) as typeof fetch);
  const abort = new AbortController(); abort.abort(); await assert.rejects(api.get(abort.signal), error => error instanceof Error && error.name === "AbortError"); assert.equal(calls, 0);
});
test("ignored transport cancellation cannot retain the bounded operation deadline", async t => {
  const timers = new Map<number, () => void>(); let serial = 0;
  t.mock.method(globalThis, "setTimeout", ((callback: () => void) => { const id = ++serial; timers.set(id, callback); return id; }) as unknown as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout);
  let resolve!: (response: Response) => void;
  const api = createGroupNotificationApi(identity, (() => new Promise<Response>(done => { resolve = done; })) as typeof fetch);
  const result = api.get(new AbortController().signal), check = assert.rejects(result, error => error instanceof MessagingClientError && error.status === 503);
  assert.equal(timers.size, 1); [...timers.values()][0](); await check; assert.equal(timers.size, 0); resolve(Response.json({ ok: true, preferences })); await Promise.resolve();
});
