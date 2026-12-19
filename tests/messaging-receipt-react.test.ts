import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { MessagingConversation, MessagingMessage } from "../shared/messaging.js";
import type { MessagingConversationReceipts, MessagingReceiptWitness } from "../shared/messaging-receipts.js";
import type { ServerToClientEvents } from "../shared/realtime/index.js";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { useConversation } from "../src/hooks/messaging/use-conversation.js";
import { useAppliedMessageReceipts, useMessageReceipts } from "../src/hooks/messaging/use-message-receipts.js";
import type { useConversations } from "../src/hooks/messaging/use-conversations.js";
import { useConversations as useActualConversations } from "../src/hooks/messaging/use-conversations.js";
import { useMessageDrafts } from "../src/hooks/messaging/use-message-drafts.js";
import { outgoingReceiptStatus } from "../src/lib/messaging/client/receipt-status.js";
import { MessageReceiptStatus } from "../src/components/messaging/message-receipt-status.js";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings.js";
import { connectionState } from "../src/lib/realtime/connection-state.js";
import { createPresenceClientController } from "../src/lib/presence/client/controller.js";
import { createMessagingRecoveryController } from "../src/lib/messaging/client/messaging-recovery-controller.js";
import { MessagingRecoveryProvider } from "../src/components/messaging/recovery-bindings.js";
import { useMessagingRealtime } from "../src/hooks/messaging/use-messaging-realtime.js";
import { ManualClock } from "./realtime-client-helpers.js";

const no = () => undefined;
const witness: MessagingReceiptWitness = { proof: `r1.ZmljdGlvbmFs.${"a".repeat(43)}`, fromSequence: "1", toSequence: "1" };
const unavailable = (conversationId: string): MessagingConversationReceipts => ({ conversationId, available: false, revision: "0", policyGeneration: "0", disclosureGeneration: "0", delivered: [], read: [], latestOutgoing: null });
async function flush() { for (let turn = 0; turn < 60; turn++) await Promise.resolve(); }

async function domFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  t.mock.method(performance, "now", () => Date.now());
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/messages" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  const events = new Map<string, Set<(value: unknown) => void>>(); const connected = connectionState("connected", { connectedAt: Date.now() });
  const realtime: RealtimeReactController<ServerToClientEvents> = { start: no, stop: no, setAuthentication: no, getSnapshot: () => connected, getServerSnapshot: () => connected, subscribe: () => no, getScope: () => 1, subscribeScope: () => no, subscribeEvent: (name, listener) => { const listeners = events.get(name) ?? new Set(); listeners.add(listener as (value: unknown) => void); events.set(name, listeners); return () => { listeners.delete(listener as (value: unknown) => void); }; }, reconnect: no, suspendForSignOut: no, recoverAfterSignOutFailure: async () => undefined };
  const { createRoot } = await import("react-dom/client"); const container = dom.window.document.getElementById("root")!; const root = createRoot(container);
  const render = async (content: import("react").ReactNode) => { await act(async () => { root.render(createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId: "member", sessionId: "session", expiresAt: Date.now() + 3_600_000 } }, content)); await flush(); }); };
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  return { dom, container, render, tick: async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); await flush(); }); }, emit: async (name: string, payload: unknown) => { await act(async () => { for (const listener of events.get(name) ?? []) listener(payload); await flush(); }); } };
}

test("real React history must apply a complete body before the350ms delivery acknowledgement", async (t) => {
  const view = await domFixture(t); const id = randomUUID(); let body!: ReadableStreamDefaultController<Uint8Array>; const acknowledgements: unknown[] = [];
  const conversation: MessagingConversation = { id, subject: "Fictional receipt delivery", conversationType: "direct", status: "active", participants: [], preview: null, lastMessageAt: null, unreadCount: "1", archived: false, canReply: true, lastReadSequence: "0", readAccessGeneration: "0" };
  const incoming: MessagingMessage = { id: randomUUID(), conversationId: id, sequence: "1", body: "An applied fictional body", createdAt: "2026-12-16T12:00:00Z", sender: { userId: "peer", name: "Fictional peer", role: "tutor", isCurrentUser: false } };
  t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
    const url = new URL(input, "http://localhost:3000");
    if (url.pathname.endsWith("/delivery")) { assert.match(view.container.textContent!, /An applied fictional body/); acknowledgements.push(JSON.parse(options.body as string)); return Response.json({ accepted: true, revision: "1" }); }
    if (url.pathname.endsWith("/receipts")) return Response.json({ items: JSON.parse(options.body as string).conversationIds.map(unavailable) });
    if (url.pathname.endsWith("/messages")) return new Response(new ReadableStream({ start(value) { body = value; } }), { headers: { "Content-Type": "application/json" } });
    return Response.json({ conversation });
  });
  const api = createMessagingClient({ userId: "member", sessionId: "session" });
  function Probe() {
    const history = useConversation(api, id, no, no);
    const inbox = { items: [], getReceiptConversationIds: () => [] } as unknown as ReturnType<typeof useConversations>;
    const receipts = useMessageReceipts({ api, selectedId: id, inbox, history, onError: no });
    useAppliedMessageReceipts(receipts, history, id, false);
    return createElement("ol", null, history.messages.map((message) => createElement("li", { key: message.id }, message.body)));
  }
  await view.render(createElement(Probe)); await view.tick(1_000); assert.deepEqual(acknowledgements, []); assert.doesNotMatch(view.container.textContent!, /An applied fictional body/);
  await act(async () => { body.enqueue(new TextEncoder().encode(JSON.stringify({ items: [incoming], nextCursor: null, receiptProof: witness }))); body.close(); await flush(); });
  assert.match(view.container.textContent!, /An applied fictional body/); await view.tick(349); assert.deepEqual(acknowledgements, []); await view.tick(1);
  assert.deepEqual(acknowledgements, [{ proofs: [witness] }]);
});

test("receipt-only updates keep the same focused editor and body, while reset removes Read immediately", async (t) => {
  const view = await domFixture(t); const id = randomUUID(); let historyRequests = 0; let receiptRequests = 0;
  const own: MessagingMessage = { id: randomUUID(), conversationId: id, sequence: "1", body: "Fictional persisted outgoing", clientMessageId: randomUUID(), createdAt: "2026-12-16T12:00:00Z", sender: { userId: "member", name: "Member", role: "student", isCurrentUser: true } };
  const conversation: MessagingConversation = { id, subject: "Receipt-only state", conversationType: "direct", status: "active", participants: [], preview: null, lastMessageAt: null, unreadCount: "0", archived: false, canReply: true, lastReadSequence: "0", readAccessGeneration: "0" };
  let read = true;
  t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
    const url = new URL(input, "http://localhost:3000");
    if (url.pathname.endsWith("/receipts")) { receiptRequests++; return Response.json({ items: [{ conversationId: id, available: true, revision: String(receiptRequests), policyGeneration: "1", disclosureGeneration: read ? "1" : "2", delivered: [witnessRange()], read: read ? [witnessRange()] : [], latestOutgoing: { messageId: own.id, sequence: "1", status: read ? "read" : "delivered" } }] }); }
    if (url.pathname.endsWith("/messages")) { historyRequests++; return Response.json({ items: [own], nextCursor: null, receiptProof: witness }); }
    if (options.method === "PATCH") assert.fail("An own-only fetch must not acknowledge delivery.");
    return Response.json({ conversation });
  });
  const api = createMessagingClient({ userId: "member", sessionId: "session" });
  function Probe() {
    const history = useConversation(api, id, no, no);
    const receipts = useMessageReceipts({ api, selectedId: id, history, inbox: { items: [], getReceiptConversationIds: () => [] } as unknown as ReturnType<typeof useConversations>, onError: no });
    return createElement("div", null, history.messages.map((message) => createElement("p", { key: message.id }, message.body)), createElement(MessageReceiptStatus, { status: outgoingReceiptStatus(own, receipts.get(id))! }), createElement("textarea", { defaultValue: "An unrelated authorized draft" }));
  }
  await view.render(createElement(Probe)); await view.tick(200); assert.match(view.container.textContent!, /Read/);
  const editor = view.container.querySelector("textarea")!; editor.focus(); editor.setSelectionRange(3, 11);
  read = false; await view.emit("conversation:receipts-changed", { version: 1, conversationId: id, reset: true });
  assert.match(view.container.textContent!, /Sent/); assert.doesNotMatch(view.container.textContent!, /Read/);
  await view.tick(1_000); assert.match(view.container.textContent!, /Delivered/); assert.equal(historyRequests, 1);
  assert.equal(view.container.querySelector("textarea"), editor); assert.equal(view.dom.window.document.activeElement, editor); assert.equal(editor.selectionStart, 3); assert.equal(editor.selectionEnd, 11);
  assert.equal(editor.value, "An unrelated authorized draft"); assert.match(view.container.textContent!, /Fictional persisted outgoing/);
});

function witnessRange() { return { fromSequence: "1", toSequence: "1" }; }

test("the existing Privacy form updates read sharing independently and preserves private, room and typing consent through negotiatedv4", async (t) => {
  const view = await domFixture(t); const { PrivacySettings } = await import("../src/components/presence/privacy-settings.js"); const { PresenceControllerProvider } = await import("../src/components/presence/presence-provider.js");
  const presence = createPresenceClientController({ userId: "member", sessionId: "session" }, () => true); presence.start(); presence.connect(true); presence.visibility(true); t.after(() => presence.dispose());
  let saved = { eligible: true, shareOnlinePresence: true, sendReadReceipts: false, shareRoomPresence: false, shareRoomTyping: false, version: "1" }; const writes: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_input: string, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get("X-Account-Privacy-Version"), "4");
    if (options.method === "PATCH") { const update = JSON.parse(options.body as string); writes.push(update); saved = { ...saved, ...update, version: String(BigInt(saved.version) + BigInt(1)) }; }
    return Response.json(saved);
  });
  await view.render(createElement(PresenceControllerProvider, { controller: presence }, createElement(PrivacySettings, { accountUserId: "member" })));
  const controls = [...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]; assert.equal(controls.length, 4); assert.equal(controls[0].checked, true); assert.equal(controls[1].checked, false); assert.equal(controls[2].checked, false); assert.equal(controls[3].checked, false); assert.equal(controls[3].disabled, true);
  await act(async () => { controls[1].click(); await flush(); }); assert.deepEqual(writes, [{ sendReadReceipts: true, version: "1" }]); assert.equal(controls[0].checked, true); assert.equal(controls[1].checked, true); assert.equal(controls[2].checked, false); assert.equal(controls[3].checked, false);
  await act(async () => { controls[0].click(); await flush(); }); assert.deepEqual(writes[1], { shareOnlinePresence: false, version: "2" }); assert.equal(controls[0].checked, false); assert.equal(controls[1].checked, true); assert.equal(controls[2].checked, false); assert.equal(controls[3].checked, false);
  await view.emit("receipts:preference", { version: 1, eligible: true, sendReadReceipts: false, preferenceVersion: "4" }); assert.equal(controls[1].checked, false);
  assert.equal(controls[2].checked, false); assert.equal(controls[3].checked, false); assert.equal(saved.shareRoomTyping, false);
  assert.match(view.container.textContent!, /This only applies to eligible adult conversations/);
});

test("a newer own receipt preference fences an old v2GET from restoring either saved setting", async (t) => {
  const view = await domFixture(t); const { PrivacySettings } = await import("../src/components/presence/privacy-settings.js"); const { PresenceControllerProvider } = await import("../src/components/presence/presence-provider.js");
  const presence = createPresenceClientController({ userId: "member", sessionId: "session" }, () => true); presence.start(); presence.connect(true); presence.visibility(true);
  presence.ownPreference({ version: 1, eligible: true, shareOnlinePresence: false, preferenceVersion: "0" }); t.after(() => presence.dispose());
  let finish!: (response: Response) => void;
  t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => { finish = resolve; }));
  await view.render(createElement(PresenceControllerProvider, { controller: presence }, createElement(PrivacySettings, { accountUserId: "member" })));
  await view.emit("receipts:preference", { version: 1, eligible: true, sendReadReceipts: false, preferenceVersion: "2" });
  await act(async () => { finish(Response.json({ eligible: true, shareOnlinePresence: true, sendReadReceipts: true, version: "1" })); await flush(); });
  const controls = [...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]; assert.equal(controls[0].checked, false); assert.equal(controls[1].checked, false);
  assert.equal(presence.getPreference()?.shareOnlinePresence, false);
});

test("receipt-only durable recovery awaits metadata without counts, inbox, history, permission or draft work", async (t) => {
  const view = await domFixture(t), clock = new ManualClock(); const calls: string[] = []; const id = randomUUID(); let changed = false;
  let release: (() => void) | undefined;
  const receiptBinding = { revision: 0, get: () => undefined, applied: no, invalidate: no, reconcile: async (ids?: readonly string[]) => { calls.push("receipts:" + (ids?.join(",") ?? "all")); if (changed) await new Promise<void>((resolve) => { release = resolve; }); } } as ReturnType<typeof useMessageReceipts>;
  const api = createMessagingClient({ userId: "member", sessionId: "session" });
  const inbox = { key: "all", search: "", error: null, refresh: () => calls.push("refresh"), ensureSnapshot: async () => { calls.push("list"); }, reconcileWindow: async () => { calls.push("list"); }, hasAvailableSnapshot: () => true } as unknown as ReturnType<typeof useConversations>;
  const history = { error: null, unavailable: false, ensureSnapshot: async () => { calls.push("history"); } } as unknown as ReturnType<typeof useConversation>;
  const recovery = createMessagingRecoveryController({ clock, isVisible: () => true, isOnline: () => true, random: () => 0.5,
    counts: async () => { calls.push("count"); }, load: async (cursor) => cursor === undefined ? { version: 2, nextCursor: "v0", requiresFullSync: true, hasMore: false, changes: [] } : changed && cursor === "v0" ? { version: 2, nextCursor: "v1", requiresFullSync: false, hasMore: false, changes: [{ type: "receipts.changed", conversationId: id }] } : { version: 2, nextCursor: changed ? "v1" : "v0", requiresFullSync: false, hasMore: false, changes: [] } });
  function Probe() { useMessagingRealtime({ api, selectedId: null, inbox, history, receipts: receiptBinding, onError: no }); return createElement("p", null, "Fictional existing workspace"); }
  recovery.start(); t.after(() => recovery.stop());
  const recoveryProps = { controller: recovery, children: createElement(Probe) };
  await view.render(createElement(MessagingRecoveryProvider, recoveryProps));
  await act(async () => { await clock.advance(2_000); await flush(); }); calls.length = 0;
  changed = true; recovery.invalidate(); await act(async () => { await clock.advance(1_000); await flush(); });
  assert.deepEqual(calls, ["receipts:" + id]); assert.equal(recovery.getSnapshot().status, "recovering");
  await act(async () => { release!(); await flush(); }); assert.equal(recovery.getSnapshot().status, "idle");
  assert.deepEqual(calls, ["receipts:" + id]);
});

test("a fresh selected archive metadata check requeues already applied content cancelled before delivery", async (t) => {
  const view = await domFixture(t); const id = randomUUID(); let archived = false; const deliveries: unknown[] = []; let historyRequests = 0;
  let confirmMetadata!: () => void;
  const metadataConfirmation = new Promise<void>((resolve) => { confirmMetadata = resolve; });
  const conversation = (): MessagingConversation => ({ id, subject: "Applied body and personal archive", conversationType: "direct", status: "active", participants: [], preview: null, lastMessageAt: null, unreadCount: "1", archived, canReply: true, lastReadSequence: "0", readAccessGeneration: "0" });
  const own: MessagingMessage = { id: randomUUID(), conversationId: id, sequence: "1", body: "An earlier persisted own message", createdAt: "2026-12-16T12:00:00Z", sender: { userId: "member", name: "Member", role: "student", isCurrentUser: true } };
  const incoming: MessagingMessage = { ...own, id: randomUUID(), sequence: "2", body: "This received body must survive a metadata cancellation", sender: { userId: "peer", name: "Peer", role: "tutor", isCurrentUser: false } };
  const incomingProof = { ...witness, fromSequence: "2", toSequence: "2" };
  const messages = [own];
  t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
    const url = new URL(input, "http://localhost:3000");
    if (url.pathname.endsWith("/delivery")) { deliveries.push(JSON.parse(options.body as string)); return Response.json({ accepted: true, revision: "1" }); }
    if (url.pathname.endsWith("/receipts")) return Response.json({ items: JSON.parse(options.body as string).conversationIds.map(unavailable) });
    if (url.pathname.endsWith("/messages")) { historyRequests++; const after = url.searchParams.get("afterSequence"); const items = messages.filter((item) => after === null || BigInt(item.sequence) > BigInt(after)); return Response.json({ items, nextCursor: null, ...(items.some((item) => !item.sender.isCurrentUser) ? { receiptProof: incomingProof } : {}) }); }
    if (url.pathname.endsWith("/summary")) { if (archived) await metadataConfirmation; return Response.json({ conversation: conversation(), matchesSearch: true, latestSequence: messages.at(-1)!.sequence }); }
    if (url.pathname === "/api/messaging/conversations") return Response.json({ items: [], nextCursor: null, capabilities: { canStart: true, mode: "adult", linkedStudents: [], guardians: [], message: null } });
    return Response.json({ conversation: conversation() });
  });
  const api = createMessagingClient({ userId: "member", sessionId: "session" });
  const recovery = createMessagingRecoveryController({ random: () => 0.5, isVisible: () => true, isOnline: () => true, counts: async () => undefined, load: async (cursor) => ({ version: 2, nextCursor: "v0", requiresFullSync: cursor === undefined, hasMore: false, changes: [] }) });
  let currentHistory!: ReturnType<typeof useConversation>;
  function Probe() {
    const drafts = useMessageDrafts();
    const inbox = useActualConversations(api, "all", "", no, no);
    const history = useConversation(api, id, no, no); currentHistory = history;
    const receipts = useMessageReceipts({ api, selectedId: id, inbox, history, onError: no });
    const coordinator = useMessagingRealtime({ api, selectedId: id, inbox, history, receipts, drafts, onError: no });
    useAppliedMessageReceipts(receipts, history, id, coordinator.historyAccessMasked || coordinator.pendingDraftAccess);
    return createElement("div", null, history.messages.map((message) => createElement("p", { key: message.id }, message.body)), createElement("output", null, history.conversation?.archived ? "Archived metadata confirmed" : "Active metadata"));
  }
  recovery.start(); t.after(() => recovery.stop());
  const recoveryProps = { controller: recovery, children: createElement(Probe) };
  await view.render(createElement(MessagingRecoveryProvider, recoveryProps));
  for (let index = 0; index < 20; index++) { await view.tick(250); if (recovery.getSnapshot().boundaryReady && recovery.getSnapshot().status === "idle") break; }
  await view.tick(1_000); assert.equal(recovery.getSnapshot().status, "idle"); assert.deepEqual(deliveries, []);
  messages.push(incoming); await act(async () => { await currentHistory.reconcile("2"); await flush(); });
  assert.match(view.container.textContent!, /This received body/); const beforeMetadata = historyRequests;
  await view.tick(100); archived = true; await view.emit("conversation:changed", { version: 1, conversationId: id });
  await view.tick(150); await view.tick(500); assert.deepEqual(deliveries, [], "Unresolved selected permission must not re-enqueue a retired proof.");
  await act(async () => { confirmMetadata(); await flush(); }); assert.match(view.container.textContent!, /Archived metadata confirmed/);
  await view.tick(349); assert.deepEqual(deliveries, []); await view.tick(1);
  assert.equal(historyRequests, beforeMetadata, "Personal metadata confirmation must not reload content merely to recover its delivery acknowledgement.");
  assert.deepEqual(deliveries, [{ proofs: [incomingProof] }]);
});
