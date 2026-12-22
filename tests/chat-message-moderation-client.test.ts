import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoomChatController, RoomChatRequestError, removedRoomMessageText, type ChatTransport } from "../src/components/chat-messages/controller";
import { RoomMessageHistory } from "../src/components/chat-messages/message-history";
import { visibleRoomUnreadPrefix } from "../src/components/chat-messages/room-unread-controller";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage, RoomMessageReconciliation, RoomMessageSendResult, RoomMessageVisibility } from "../src/lib/chat-rooms/message-types";

const room: RoomChatRoom = { id: "room", name: "Learning", description: null, subject: "Maths", educationLevel: "GCSE", rules: null, visibility: "public", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: true, canManage: false };
const message = (n: number, revision = "0", removed = false, own = false): RoomChatMessage => ({ id: `message-${n}`, body: removed ? removedRoomMessageText : `Immutable original ${n}`, createdAt: "2026-12-19T10:00:00.000Z", displayName: removed ? "Participant" : "Author", isOwnMessage: own, removed, moderationRevision: revision });
const page = (items: readonly RoomChatMessage[], direction: RoomMessagePage["direction"] = "initial"): RoomMessagePage => ({ direction, items, olderCursor: "before", newerCursor: "after", rangeBeforeCursor: "before", rangeAfterCursor: "after", hasMoreNewer: false, room, visibilityKey: "blocks-1" });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
const flush = async () => { for (let n = 0; n < 10; n++) await Promise.resolve(); };
function fixture(items = [message(1), message(2)]) {
  const transport: { -readonly [K in keyof ChatTransport]: ChatTransport[K] } = {
    read: async () => page([], "newer"), authority: async ids => ({ allowedIds: ids, room, visibilityKey: "blocks-1" }), send: async () => ({ message: message(3, "0", false, true), idempotent: false }),
  };
  const controller = createRoomChatController({ context: "original", departure: null, room, page: page(items) }, transport, () => "logical-id");
  return { controller, transport };
}
const assertRedacted = (value: RoomChatMessage | undefined, revision: string) => {
  assert(value); assert.equal(value.body, removedRoomMessageText); assert.equal(value.displayName, "Participant"); assert.equal(value.removed, true); assert.equal(value.moderationRevision, revision);
};

test("an older edit projection never replaces a newer body and removal clears every editing right", async () => {
  const original=message(1,"0",false,true);
  const current={...original,body:"Current replacement",editRevision:2,editToken:"a".repeat(43),editUntil:"2026-12-19T10:15:00.000Z",editServerNow:"2026-12-19T10:01:00.000Z",canViewEdits:true as const};
  const f=fixture([current]);
  await f.controller.verify();
  f.controller.setDraft("A separate question");
  f.transport.authority=async ids=>({allowedIds:ids,room,visibilityKey:"blocks-1",updatedMessages:[{...original,body:"Obsolete replacement",editRevision:1}]});
  await f.controller.verify();
  assert.equal(f.controller.getSnapshot().messages[0].body,current.body);
  const held=deferred<RoomMessageReconciliation>();
  f.transport.reconcile=()=>held.promise;
  const pending=f.controller.reconcileLive(true);await flush();
  f.controller.moderated({messageId:original.id,revision:"1",removed:true});
  held.resolve({allowedIds:[original.id],page:page([],"newer"),reset:false,updatedMessages:[current]});
  await pending;
  const item=f.controller.getSnapshot().messages[0];
  assertRedacted(item,"1");
  assert(!item.editToken&&!item.editUntil&&!item.editRevision&&!item.canViewEdits);
  assert.equal(item.editServerNow,undefined);
  assert.equal(f.controller.getSnapshot().draft,"A separate question");
  f.controller.stop();
});

test("removal hints immediately conceal only the retained target and preserve composer/window state", async () => {
  const f = fixture(); await f.controller.verify(); f.controller.setDraft("Unsaved mathematics");
  const before = f.controller.getSnapshot(); f.controller.moderated({ messageId: "message-1", revision: "1", removed: true });
  const after = f.controller.getSnapshot(); assertRedacted(after.messages[0], "1"); assert.equal(after.messages[1].body, "Immutable original 2");
  assert.equal(after.access, "ready"); assert.equal(after.draft, "Unsaved mathematics"); assert.equal(after.olderCursor, before.olderCursor); assert.equal(after.newerCursor, before.newerCursor); assert.equal(after.movement, "none");
  f.controller.stop(); assert.equal(f.controller.moderationDiagnostics().retained, 0);
});

test("a held old history page cannot restore removed text or overwrite a newer restoration", async () => {
  const f = fixture(); await f.controller.verify(); const old = deferred<RoomMessagePage>(); f.transport.read = () => old.promise;
  const pending = f.controller.refresh(); await flush();
  f.controller.moderated({ messageId: "message-1", revision: "1", removed: true });
  f.controller.moderated({ messageId: "message-1", revision: "2", removed: false });
  assertRedacted(f.controller.getSnapshot().messages[0], "2");
  old.resolve(page([message(1), message(3)], "newer")); await pending;
  assertRedacted(f.controller.getSnapshot().messages.find(item => item.id === "message-1"), "2");
  f.transport.authority = async ids => ({ allowedIds: ids, room, visibilityKey: "blocks-1", updatedMessages: [message(1, "2")] });
  await f.controller.verify(); assert.equal(f.controller.getSnapshot().messages[0].body, "Immutable original 1");
  const anotherHeld = deferred<RoomMessagePage>(); f.transport.read = () => anotherHeld.promise;
  const anotherPending = f.controller.refresh(); await flush(); anotherHeld.resolve(page([message(1, "1", true)], "newer")); await anotherPending;
  assert.equal(f.controller.getSnapshot().messages[0].body, "Immutable original 1"); assert.equal(f.controller.getSnapshot().messages[0].moderationRevision, "2");
  f.controller.moderated({ messageId: "message-1", revision: "1", removed: true });
  assert.equal(f.controller.getSnapshot().messages[0].body, "Immutable original 1"); f.controller.stop();
});

test("held reconciliation and authority responses apply monotone content fences to all copies", async () => {
  for (const mode of ["authority", "reconcile"] as const) {
    const f = fixture(); await f.controller.verify();
    const heldAuthority = deferred<RoomMessageVisibility>(), heldReconcile = deferred<RoomMessageReconciliation>();
    if (mode === "authority") f.transport.authority = () => heldAuthority.promise;
    else f.transport.reconcile = () => heldReconcile.promise;
    const pending = f.controller.reconcileLive(true); await flush();
    f.controller.moderated({ messageId: "message-1", revision: "3", removed: true });
    if (mode === "authority") heldAuthority.resolve({ allowedIds: ["message-1", "message-2"], room, visibilityKey: "blocks-1", updatedMessages: [message(1)] });
    else heldReconcile.resolve({ allowedIds: ["message-1", "message-2"], page: page([], "newer"), reset: false, updatedMessages: [message(1)] });
    await pending; assertRedacted(f.controller.getSnapshot().messages.find(item => item.id === "message-1"), "3"); f.controller.stop();
  }
});

test("reconnect repairs a missed removal across the retained older window without moving the draft or anchor", async () => {
  const f = fixture(Array.from({ length: 50 }, (_, n) => message(n + 51))); await f.controller.verify();
  f.transport.read = async () => page(Array.from({ length: 50 }, (_, n) => message(n + 1)), "older"); await f.controller.older();
  f.controller.setDraft("Keep this draft"); const before = f.controller.getSnapshot();
  f.transport.authority = async ids => ({ allowedIds: ids, room, visibilityKey: "blocks-1", updatedMessages: [message(2, "1", true), message(99, "1", true)] });
  await f.controller.verify(true); const after = f.controller.getSnapshot();
  assert.equal(after.messages.length, 100); assert.equal(after.messages[0].id, "message-1"); assert.equal(after.messages.at(-1)?.id, "message-100");
  assertRedacted(after.messages[1], "1"); assertRedacted(after.messages[98], "1"); assert.equal(after.draft, "Keep this draft"); assert.equal(after.olderCursor, before.olderCursor); assert.equal(after.newerCursor, before.newerCursor); f.controller.stop();
});

test("a held send ACK cannot show removed original text and pre-ACK bodies never enter ordinary history", async () => {
  const f = fixture(); await f.controller.verify(); const held = deferred<RoomMessageSendResult>(); f.transport.send = () => held.promise;
  f.controller.setDraft("My newly submitted text"); const sending = f.controller.send(); await flush();
  assert.equal(f.controller.getSnapshot().ownMessages.length, 0); assert.equal(f.controller.getSnapshot().messages.length, 2);
  f.controller.setDraft("New unsent draft"); f.controller.moderated({ messageId: "message-3", revision: "1", removed: true });
  held.resolve({ message: message(3, "0", false, true), idempotent: false }); await sending;
  assertRedacted(f.controller.getSnapshot().ownMessages[0], "1"); assert.equal(f.controller.getSnapshot().draft, "New unsent draft"); assert.equal(f.controller.getSnapshot().failed.length, 0); f.controller.stop();
});

test("already acknowledged own copies are concealed immediately, including idempotent replay", async () => {
  const f = fixture(); await f.controller.verify(); f.controller.setDraft("Own message"); await f.controller.send();
  assert.equal(f.controller.getSnapshot().ownMessages.length, 1);
  f.controller.moderated({ messageId: "message-3", revision: "2", removed: true }); assertRedacted(f.controller.getSnapshot().ownMessages[0], "2");
  f.transport.authority = async ids => ({ allowedIds: ids, room, visibilityKey: "blocks-1", updatedMessages: [message(3, "0", false, true)] });
  await f.controller.verify(); assertRedacted(f.controller.getSnapshot().ownMessages[0], "2"); f.controller.stop();
});

test("unknown target fences remain bounded and fence held response cohorts before eviction", async () => {
  const f = fixture(); await f.controller.verify(); const held = deferred<RoomMessagePage>(); f.transport.read = () => held.promise;
  const pending = f.controller.refresh(); await flush();
  for (let n = 10; n < 5010; n++) { f.controller.moderated({ messageId: `message-${n}`, revision: "1", removed: true }); assert(f.controller.moderationDiagnostics().retained <= 512); }
  assert(f.controller.moderationDiagnostics().contentEpoch > 0);
  f.transport.read = async () => page([], "newer"); held.resolve(page([message(11)], "newer")); await pending;
  assert(!f.controller.getSnapshot().messages.some(item => item.id === "message-11" && !item.removed));
  assert(f.controller.moderationDiagnostics().retained <= 200); f.controller.stop(); assert.equal(f.controller.moderationDiagnostics().retained, 0);
});

test("removed history markup has no author, original content, report action or unread boundary", () => {
  const placeholder = message(1, "1", true); let actions = 0;
  const html = renderToStaticMarkup(createElement(RoomMessageHistory, { messages: [placeholder], clock: null, firstUnreadId: placeholder.id, actions: () => { actions++; return createElement("button", null, "Report message"); } }));
  assert(html.includes(removedRoomMessageText)); assert(!html.includes("Immutable original")); assert(!html.includes("data-unread-divider")); assert(!html.includes("Report message")); assert.equal(actions, 0);
  const ordinary = renderToStaticMarkup(createElement(RoomMessageHistory, { messages: [message(2)], clock: null, firstUnreadId: "message-2" }));
  assert(ordinary.includes("data-unread-divider"));
});

test("visible unread prefixes skip removed gaps and never rewind to a restored message behind the boundary", () => {
  const messages = [message(1, "2"), message(2, "1", true), message(3), message(4, "1", true), message(5), message(6)];
  assert.deepEqual(visibleRoomUnreadPrefix(messages, "message-3", new Set(["message-3", "message-5"])), ["message-3", "message-5"]);
  assert.deepEqual(visibleRoomUnreadPrefix(messages, "message-3", new Set(["message-5"])), []);
  assert.deepEqual(visibleRoomUnreadPrefix(messages, "message-2", new Set(messages.map(item => item.id))), []);
});

test("100 resets during a retained read get one paced follow-up and never commit stale rights",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:10000});
  const target=message(1,"0",false,true),f=fixture([target]);
  t.after(()=>f.controller.stop());
  await f.controller.verify();
  const held=deferred<RoomMessageReconciliation>();
  const result={allowedIds:[target.id],page:page([],"newer"),reset:false,updatedMessages:[target]};
  let calls=0;
  f.transport.reconcile=async()=>++calls===1?held.promise:result;
  const pending=f.controller.reconcileLive(true);
  for(let i=0;i<100;i++){
    f.controller.contentChanged();
    void f.controller.reconcileLive(true);
  }
  held.resolve({...result,updatedMessages:[{...target,editToken:"obsolete"}]});
  await pending;
  assert.equal(f.controller.getSnapshot().messages[0].editToken,undefined);
  t.mock.timers.tick(2099);await flush();assert.equal(calls,1);
  t.mock.timers.tick(1);await flush();assert.equal(calls,2);
  t.mock.timers.tick(60000);await flush();assert.equal(calls,2);
});

test("rate-limited revalidation waits for Retry-After and terminal failure retires access",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:10000});
  const f=fixture();t.after(()=>f.controller.stop());await f.controller.verify();
  let calls=0;
  f.transport.reconcile=async()=>{if(++calls===1)throw new RoomChatRequestError(429,"RATE_LIMITED",4000);throw new RoomChatRequestError(403,"FORBIDDEN");};
  f.controller.contentChanged();await f.controller.reconcileLive();
  f.controller.contentChanged();await f.controller.reconcileLive();
  t.mock.timers.tick(3999);await flush();assert.equal(calls,1);
  t.mock.timers.tick(1);await flush();assert.equal(calls,2);
  assert.equal(f.controller.getSnapshot().access,"denied");assert.equal(f.controller.getSnapshot().messages.length,0);
});

test("independent withdrawal clears retained attachments before delayed reconciliation, 429 and network failure", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const original = { ...message(1), attachments: [{ id: "id", name: "Private.txt", kind: "txt" as const, bytes: 12 }] };
  const f = fixture([original]);
  t.after(() => f.controller.stop());
  await f.controller.verify();
  const held = deferred<RoomMessageReconciliation>();
  let reads = 0;
  f.transport.reconcile = async () => {
    if (++reads === 1) return held.promise;
    if (reads === 2) throw new RoomChatRequestError(429, "RATE_LIMITED", 4000);
    throw new TypeError("offline");
  };
  const current = () => f.controller.getSnapshot().messages[0];
  f.controller.contentChanged(false);
  assert.equal(current().attachments?.[0].name, "Private.txt");
  const read = f.controller.reconcileLive(true);
  f.controller.contentChanged(true);
  assert.equal(current().attachments, undefined);
  held.resolve({ allowedIds: [original.id], page: page([], "newer"), reset: false, updatedMessages: [original] });
  await read;
  assert.equal(current().attachments, undefined);
  t.mock.timers.tick(2100);
  await flush();
  assert.equal(reads, 2);
  assert.equal(current().attachments, undefined);
  t.mock.timers.tick(4000);
  await flush();
  assert.equal(reads, 3);
  assert.equal(current().attachments, undefined);
  assert.equal(f.controller.getSnapshot().access, "temporary");
});

test("an unconfirmed attachment send cannot be retried after an authoritative upload shutdown", async t => {
  const f = fixture();
  t.after(() => f.controller.stop());
  let calls = 0;
  f.transport.authority = async ids => ({ allowedIds: ids, visibilityKey: "blocks-1",
    room: { ...room, attachmentLimits: { maxFiles: 3, maxBytes: 1000, total: 3000 } } });
  f.transport.send = async () => { calls++; throw new TypeError("Lost confirmation"); };
  await f.controller.verify();
  f.controller.setDraft("Unconfirmed draft");
  await f.controller.send(["file"]);
  assert.equal(calls, 1);
  const attempt = f.controller.getSnapshot().failed[0];
  assert(attempt);
  f.transport.authority = async ids => ({ allowedIds: ids, visibilityKey: "blocks-1", room });
  await f.controller.verify();
  await f.controller.retry(attempt.id);
  await f.controller.send(["file"]);
  assert.equal(calls, 1);
  assert.equal(f.controller.getSnapshot().draft, "Unconfirmed draft");
});
