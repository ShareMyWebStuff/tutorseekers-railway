import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagedMemberDetail, ManagedMemberPage } from "../shared/chat-room-member-management";
import { postingMuteDurations, type ManagedPostingMuteInput, type ManagedPostingMuteResult, type ManagedPostingMuteReview, type PostingMuteStatus } from "../shared/chat-room-posting-mutes";
import { createMemberManagementApi, isManagedPostingMuteResult, isManagedPostingMuteReview, type MemberManagementApi } from "../src/lib/chat-rooms/client/member-management-api";
import { createMemberManagementController } from "../src/lib/chat-rooms/client/member-management-controller";
import { availablePostingMuteDurations, isPostingMuteStatus } from "../src/lib/chat-rooms/client/posting-mutes";
import { MessagingClientError } from "../src/lib/messaging/client/errors";
import { createPostingMuteReconciler } from "../src/components/chat-messages/posting-mute-reconciler";
import { createRoomChatController, type ChatTransport, type RoomChatClock } from "../src/components/chat-messages/controller";
import type { RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";

const roomId = "11111111-1111-4111-8111-111111111111", ref = `v1.${"a".repeat(100)}`, now = "2026-12-20T12:00:00.000Z";
const member = { memberRef: ref, displayName: "Approved member", roomRole: "member" as const, membershipStatus: "active" as const, joinedAt: now };
const detail: ManagedMemberDetail = { ...member, leftAt: null, effectiveRestrictionStatus: null, higherAuthorityRestriction: false, restrictions: [], postingMute: { muted: false, expiresAt: null, serverNow: now } };
const page: ManagedMemberPage = { room: { id: roomId, name: "Managed room", status: "active", maxMembers: 100, authority: "room_owner", postingMutesEnabled: true }, summary: { total: 1, active: 1, left: 0, removed: 0, restricted: 0, banned: 0 }, items: [member], nextCursor: null };
const capability = { action: "mute" as const, token: `v1.${"c".repeat(100)}` };
const review: ManagedPostingMuteReview = { detail, postingMute: detail.postingMute!, layers: [], higherAuthorityMute: false, actions: [capability], reasonCodes: ["harassment", "other"], durations: postingMuteDurations };
const muted: PostingMuteStatus = { muted: true, expiresAt: "2026-12-20T12:15:00.000Z", serverNow: now };
const result: ManagedPostingMuteResult = { detail: { ...detail, postingMute: muted }, review: { ...review, postingMute: muted, detail: { ...detail, postingMute: muted } }, idempotent: false, outcome: "muted" };
const flush = async () => { for (let n = 0; n < 40; n++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
async function fixture(enabled = true) {
  const inputs: ManagedPostingMuteInput[] = []; let postingReads = 0;
  const api: { -readonly [K in keyof MemberManagementApi]: MemberManagementApi[K] } = { list: async () => ({ ...page, room: { ...page.room, postingMutesEnabled: enabled || undefined } }), detail: async () => detail,
    postingReview: async () => { postingReads++; return review; }, postingAct: async (_ref, input) => { inputs.push(input); return result; } };
  const controller = createMemberManagementController({ api, query: { roomId, status: "active", search: "Approved" } });
  controller.start(); controller.resume(); await flush(); await controller.detail(ref);
  controller.beginPostingAction(capability); controller.updatePostingAction({ reasonCode: "harassment", confirmed: true, notes: "Protected explanation" });
  return { controller, api, inputs, reads: () => postingReads };
}

test("posting contracts reject confidential extras, unsupported duration and duplicate authority layers", () => {
  assert(isManagedPostingMuteReview(review)); assert(isManagedPostingMuteResult(result)); assert(isPostingMuteStatus(muted));
  for (const value of [{ ...review, protectedNotes: "private" }, { ...review, durations: ["3_days"] }, { ...review, postingMute: { ...muted, actorId: "private" } },
    { ...review, actions: [{ ...capability, identityId: "private" }] }, { ...review, layers: Array.from({ length: 2 }, () => ({ authority: "room_owner", imposedAt: now, expiresAt: null })) }]) assert(!isManagedPostingMuteReview(value));
  assert(!isManagedPostingMuteResult({ ...result, auditIds: [] })); assert(!isPostingMuteStatus({ muted: false, expiresAt: now, serverNow: now }));
});
test("posting mutation uses same-origin scoped POST with no caller-supplied expiry", async () => {
  let request: { path: string; init?: RequestInit } | undefined;
  const api = createMemberManagementApi({ roomId, scope: "scope" }, async (path, init) => { request = { path: String(path), init }; return Response.json({ ok: true, result }); });
  const input: ManagedPostingMuteInput = { token: capability.token, clientActionId: crypto.randomUUID(), reasonCode: "other", notes: "Reason", confirmed: true, duration: "15_minutes" };
  await api.postingAct(ref, input, new AbortController().signal);
  assert.equal(request?.path, `/api/chat-rooms/${roomId}/members/manage/${ref}/posting-mutes`); assert.equal(request?.init?.method, "POST"); assert.equal(request?.init?.credentials, "same-origin");
  assert.equal(request?.init?.cache, "no-store"); assert.equal(new Headers(request?.init?.headers).get("X-Chat-Member-Management-Scope"), "scope"); assert.deepEqual(JSON.parse(String(request?.init?.body)), input);
});
test("disabled deployment gate makes no posting-review request or action available", async () => {
  const f = await fixture(false); assert.equal(f.reads(), 0); assert.equal(f.controller.getSnapshot().postingConfirmation, null); assert.equal(await f.controller.confirmPostingAction(), false); assert.equal(f.inputs.length, 0); f.controller.stop();
});
test("a failed paired detail review cancels its still-pending sibling request", async () => {
  const f = await fixture(), held = deferred<ManagedPostingMuteReview>(); let signal: AbortSignal | undefined;
  f.api.review = async () => { throw new MessagingClientError(503); };
  f.api.postingReview = async (_ref, ownSignal) => { signal = ownSignal; return held.promise; };
  await f.controller.detail(ref); assert.equal(signal?.aborted, true); assert.equal(f.controller.getSnapshot().detail, null);
  held.resolve(review); await flush(); assert.equal(f.controller.getSnapshot().postingReview, null); f.controller.stop();
});
test("pending posting action cannot be duplicated or replaced and retains one operation reference on temporary failure", async () => {
  const f = await fixture(), held = deferred<ManagedPostingMuteResult>(); let calls = 0; const ids: string[] = [];
  f.api.postingAct = async (_ref, input) => { calls++; ids.push(input.clientActionId); return calls === 1 ? held.promise : { ...result, idempotent: true }; };
  const first = f.controller.confirmPostingAction(); await flush(); f.controller.beginPostingAction(capability); f.controller.cancelPostingAction(); f.controller.updatePostingAction({ notes: "Replacement" });
  assert.equal(await f.controller.confirmPostingAction(), false); assert.equal(calls, 1); assert.equal(f.controller.getSnapshot().postingConfirmation?.notes, "Protected explanation");
  held.reject(new MessagingClientError(503)); assert.equal(await first, false); assert.equal(await f.controller.confirmPostingAction(), true); assert.equal(ids[0], ids[1]); f.controller.stop();
});
test("Other, valid duration and explicit confirmation are required before a posting request", async () => {
  const f = await fixture(); f.controller.updatePostingAction({ reasonCode: "other", notes: " " }); await f.controller.confirmPostingAction();
  f.controller.updatePostingAction({ notes: "Explanation", confirmed: false }); await f.controller.confirmPostingAction();
  f.controller.updatePostingAction({ notes: "x".repeat(2001), confirmed: true }); await f.controller.confirmPostingAction();
  f.controller.updatePostingAction({ notes: "Reason", duration: "forged" as "5_minutes" }); await f.controller.confirmPostingAction(); assert.equal(f.inputs.length, 0); f.controller.stop();
});
test("extension choices cannot silently shorten a selected layer or replace an indefinite mute", () => {
  const extension = { action: "extend" as const, token: capability.token, expiresAt: "2026-12-21T12:00:00.000Z" };
  assert.deepEqual(availablePostingMuteDurations(review, extension), ["7_days", "indefinite"]);
  assert.deepEqual(availablePostingMuteDurations(review, { ...extension, expiresAt: null }), []);
});
test("posting conflicts refresh current information once without automatically repeating the action", async () => {
  const f = await fixture(); let writes = 0, reads = 0; f.api.postingAct = async () => { writes++; throw new MessagingClientError(409); }; f.api.list = async () => { reads++; return page; };
  assert.equal(await f.controller.confirmPostingAction(), false); assert.equal(writes, 1); assert.equal(reads, 1); assert.equal(f.controller.getSnapshot().postingConfirmation, null); assert.match(f.controller.getSnapshot().notice, /not repeated/); f.controller.stop();
});
for (const boundary of ["suspend", "deny", "invalidate"] as const) test(`${boundary} clears protected posting notes and fences a delayed result`, async () => {
  const f = await fixture(), held = deferred<ManagedPostingMuteResult>(); let signal: AbortSignal | undefined;
  f.api.postingAct = async (_ref, _input, current) => { signal = current; return held.promise; };
  const pending = f.controller.confirmPostingAction(); await flush(); f.controller[boundary](); assert.equal(signal?.aborted, true); assert.equal(f.controller.getSnapshot().postingConfirmation, null);
  held.resolve(result); assert.equal(await pending, false); assert.equal(f.controller.getSnapshot().postingReview, null); f.controller.stop();
});
test("a partial unmute keeps other layers visible and preserves the applied membership filters", async () => {
  const f = await fixture(); f.api.postingAct = async () => ({ ...result, outcome: "revoked" }); assert.equal(await f.controller.confirmPostingAction(), true);
  assert.match(f.controller.getSnapshot().notice, /Another active posting restriction remains/); assert.deepEqual(f.controller.currentQuery(), { roomId, status: "active", search: "Approved" }); f.controller.stop();
});

function fakeClock() {
  let time = 0, next = 0; const callbacks = new Map<number, { callback(): void; due: number }>();
  const clock: RoomChatClock = { now: () => time, setTimeout(callback, delay) { const id = ++next; callbacks.set(id, { callback, due: time + delay }); return id as unknown as ReturnType<typeof setTimeout>; }, clearTimeout(timer) { callbacks.delete(timer as unknown as number); } };
  const advance = async (delay: number) => { time += delay; for (const [id, task] of [...callbacks]) if (task.due <= time) { callbacks.delete(id); task.callback(); } await flush(); };
  return { clock, callbacks, advance };
}
test("expiry scheduling uses relative database time, one timer and no browser date", async () => {
  const f = fakeClock(); let checks = 0; const reconciler = createPostingMuteReconciler(() => { checks++; }, f.clock);
  reconciler.observe(muted); assert.equal(f.callbacks.size, 1); await f.advance(899_999); assert.equal(checks, 0); await f.advance(51); assert.equal(checks, 1);
  assert.equal(reconciler.diagnostics().timers, 0); reconciler.stop();
});
test("an old expiry callback cannot clear or recheck an extended mute", async () => {
  const f = fakeClock(); let checks = 0; const reconciler = createPostingMuteReconciler(() => { checks++; }, f.clock);
  reconciler.observe(muted); const old = [...f.callbacks.values()][0].callback;
  reconciler.observe({ ...muted, expiresAt: "2026-12-20T13:00:00.000Z" }); old(); assert.equal(checks, 0); assert.equal(f.callbacks.size, 1);
  await f.advance(900_050); assert.equal(checks, 0); reconciler.stop(); assert.equal(f.callbacks.size, 0);
});
test("indefinite, suspended and stopped views retain no expiry resource; repeated expiry responses are bounded", async () => {
  const f = fakeClock(); let checks = 0; const reconciler = createPostingMuteReconciler(() => { checks++; }, f.clock);
  reconciler.observe({ ...muted, expiresAt: null }); assert.equal(f.callbacks.size, 0); reconciler.observe(muted); reconciler.pause(); assert.equal(f.callbacks.size, 0);
  for (let n = 0; n < 5; n++) { reconciler.observe(muted); await f.advance(900_050); }
  assert.equal(checks, 2); assert.equal(f.callbacks.size, 0); reconciler.stop(); reconciler.observe(muted); assert.equal(f.callbacks.size, 0);
});
test("participant expiry waits for authority while preserving history and draft, and never automatically sends", async () => {
  const f = fakeClock(); let currentMute: PostingMuteStatus = { muted: false, expiresAt: null, serverNow: now }, sends = 0;
  const room = (): RoomChatRoom => ({ id: roomId, name: "Room", description: null, subject: null, educationLevel: null, rules: null, visibility: "public", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: !currentMute.muted, postingMute: currentMute, readOnlyMessage: null, canLeave: true, canManage: false });
  const message = { id: "message-one", body: "Readable message", displayName: "Participant", isOwnMessage: false, createdAt: now };
  const page = (): RoomMessagePage => ({ room: room(), items: [message], direction: "initial", visibilityKey: "same-admission", olderCursor: null, newerCursor: "after", rangeBeforeCursor: null, rangeAfterCursor: "after", hasMoreNewer: false });
  const held = deferred<void>(); let hold = false;
  const transport: ChatTransport = { read: async () => page(), authority: async () => { if (hold) await held.promise; return { room: room(), allowedIds: [message.id], visibilityKey: "same-admission" }; }, send: async () => { sends++; return { message, idempotent: false }; } };
  const controller = createRoomChatController({ context: "context", departure: null }, transport, () => "operation", f.clock);
  await controller.verify(); controller.setDraft("Unsent draft"); currentMute = muted; await controller.verify(); await controller.send();
  assert.equal(sends, 0); assert.equal(controller.getSnapshot().messages[0].body, message.body); hold = true;
  await f.advance(900_050); assert.equal(controller.getSnapshot().room?.canSend, false); assert.equal(controller.getSnapshot().draft, "Unsent draft");
  currentMute = { muted: false, expiresAt: null, serverNow: "2026-12-20T12:15:01.000Z" }; held.resolve(); await flush();
  assert.equal(controller.getSnapshot().room?.canSend, true); assert.equal(controller.getSnapshot().draft, "Unsent draft"); assert.equal(sends, 0); controller.stop(); assert.equal(f.callbacks.size, 0);
});
