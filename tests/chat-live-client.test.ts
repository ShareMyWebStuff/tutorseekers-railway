import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { ServerToClientEvents } from "../shared/realtime";
import type { RoomSubscriptionInput, RoomSubscriptionAcknowledgement } from "../shared/realtime/room-events";
import { createRoomLiveRefresh, type RoomLiveRefreshClock } from "../src/components/chat-messages/live-refresh";
import { useRealtimeRoomMessages } from "../src/components/chat-messages/use-realtime-room-messages";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { connectionState } from "../src/lib/realtime/connection-state";
import { createRoomChatTransport } from "../src/components/chat-messages/transport";
import { createRoomChatController } from "../src/components/chat-messages/controller";
import type { RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";
import { clientFixture, deferred, flushWork } from "./realtime-client-helpers";

const roomId = "00000000-0000-4000-8000-000000000009", otherId = "00000000-0000-4000-8000-000000000010";
const input = { roomId, subscriptionId: "00000000-0000-4000-8000-000000000011" };
const room: RoomChatRoom = { id: roomId, name: "Room", description: null, subject: null, educationLevel: null, rules: null, visibility: "public", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: true, canManage: false };
const page = (n: number): RoomMessagePage => ({ room, items: [{ id: `message-${n}`, body: `Body ${n}`, displayName: "Member", isOwnMessage: false, createdAt: "2026-12-18T00:00:00Z" }], direction: "newer", visibilityKey: "one", olderCursor: null, newerCursor: `after-${n}`, rangeBeforeCursor: `before-${n}`, rangeAfterCursor: `after-${n}`, hasMoreNewer: false });

test("a burst uses one fixed timer and one in-flight retrieval while retaining its final dirty follow-up", async () => {
  const callbacks = new Set<() => void>();
  const clock: RoomLiveRefreshClock = { setTimeout(callback) { callbacks.add(callback); return callback as unknown as ReturnType<typeof setTimeout>; }, clearTimeout(handle) { callbacks.delete(handle as unknown as () => void); } };
  const held = deferred<boolean>(); let calls = 0, concurrent = 0, maximum = 0;
  const refresh = createRoomLiveRefresh(async () => { calls++; concurrent++; maximum = Math.max(maximum, concurrent); try { return calls === 1 ? await held.promise : false; } finally { concurrent--; } }, clock);
  const tick = async () => { const work = [...callbacks]; callbacks.clear(); for (const callback of work) callback(); await flushWork(); };
  for (let index = 0; index < 100; index++) refresh.signal(); assert.equal(callbacks.size, 1);
  await tick(); assert.equal(calls, 1);
  for (let index = 0; index < 100; index++) refresh.signal(); assert.equal(callbacks.size, 0);
  held.resolve(false); await flushWork(); assert.equal(callbacks.size, 1);
  await tick(); assert.equal(calls, 2); assert.equal(maximum, 1); assert.equal(callbacks.size, 0);
  refresh.signal(); refresh.stop(); assert.equal(callbacks.size, 0); refresh.signal(); assert.equal(callbacks.size, 0);
});

test("the default refresh clock invokes browser timers with their required global receiver", async () => {
  const originalSet = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!;
  const originalClear = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout")!;
  const handle = 123 as unknown as ReturnType<typeof setTimeout>;
  let scheduled: (() => void) | undefined, calls = 0, cleared = 0;
  try {
    Object.defineProperty(globalThis, "setTimeout", { configurable: true, writable: true, value: function(this: unknown, callback: () => void) {
      assert.equal(this, globalThis, "Browser setTimeout requires the Window/global receiver."); scheduled = callback; return handle;
    } });
    Object.defineProperty(globalThis, "clearTimeout", { configurable: true, writable: true, value: function(this: unknown, timer: ReturnType<typeof setTimeout>) {
      assert.equal(this, globalThis, "Browser clearTimeout requires the Window/global receiver."); assert.equal(timer, handle); cleared++;
    } });
    const refresh = createRoomLiveRefresh(async () => { calls++; return false; });
    refresh.signal(); assert(scheduled); scheduled(); await flushWork(); assert.equal(calls, 1);
    refresh.signal(); refresh.stop(); assert.equal(cleared, 1);
  } finally {
    Object.defineProperty(globalThis, "setTimeout", originalSet);
    Object.defineProperty(globalThis, "clearTimeout", originalClear);
  }
});

test("existing authenticated controller rejects delayed room acknowledgements after an account switch", async t => {
  const view = clientFixture(t), socket = await view.connect();
  const held = deferred<RoomSubscriptionAcknowledgement>(); const requests: RoomSubscriptionInput[] = [];
  Object.assign(socket, { subscribeRoom(value: RoomSubscriptionInput) { requests.push(value); return held.promise; }, unsubscribeRoom() { return true; } });
  const pending = view.controller.subscribeRoom!(input); assert.deepEqual(requests, [input]);
  view.authenticate({ userId: "other-account", sessionId: "other-session" });
  held.resolve({ ok: true, ...input }); assert.equal(await pending, null);
  assert.equal(view.controller.unsubscribeRoom!(input), false);
});

class RoomController implements RealtimeReactController<ServerToClientEvents> {
  private state = connectionState("connected", { connectedAt: 1 });
  private scope = 1;
  readonly listeners = new Set<() => void>();
  readonly scopes = new Set<() => void>();
  readonly events = new Map<string, Set<(value: unknown) => void>>();
  readonly requests: RoomSubscriptionInput[] = [];
  readonly removed: RoomSubscriptionInput[] = [];
  acknowledge: (value: RoomSubscriptionInput) => Promise<RoomSubscriptionAcknowledgement | null> = async value => ({ ok: true, ...value });
  start() {} stop() {} setAuthentication() {}
  getSnapshot = () => this.state;
  getServerSnapshot = () => this.state;
  getScope = () => this.scope;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  subscribeScope = (listener: () => void) => { this.scopes.add(listener); return () => { this.scopes.delete(listener); }; };
  subscribeEvent<Event extends keyof ServerToClientEvents & string>(name: Event, listener: (...args: Parameters<ServerToClientEvents[Event]>) => void) {
    const callback = (value: unknown) => listener(...[value] as Parameters<ServerToClientEvents[Event]>);
    const set = this.events.get(name) ?? new Set(); set.add(callback); this.events.set(name, set);
    return () => { set.delete(callback); };
  }
  subscribeRoom(value: RoomSubscriptionInput) { this.requests.push(value); return this.acknowledge(value); }
  unsubscribeRoom(value: RoomSubscriptionInput) { this.removed.push(value); return true; }
  reconnect() {} suspendForSignOut() {} async recoverAfterSignOutFailure() {}
  emit(name: string, value: unknown) { for (const listener of this.events.get(name) ?? []) listener(value); }
  connection(connected: boolean) { this.state = connectionState(connected ? "connected" : "reconnecting", { connectedAt: connected ? (this.state.connectedAt ?? 1) + 1 : null }); for (const listener of this.listeners) listener(); }
  get eventCount() { return [...this.events.values()].reduce((total, set) => total + set.size, 0); }
}

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const realtime = new RoomController(), reads: unknown[] = []; let currentPage = page(101);
  const controller = createRoomChatController({ context: "original", departure: null, room, page: { ...page(100), direction: "initial" } }, {
    async read(query) { reads.push(query); return currentPage; }, async authority(ids) { return { allowedIds: ids, room, visibilityKey: "one" }; }, async send() { throw Error("not used"); },
  });
  await controller.verify();
  const root = createRoot(dom.window.document.getElementById("root")!);
  let selected = roomId;
  const invalidations:boolean[]=[];
  function Probe() {
    const value = useRealtimeRoomMessages({ roomId: selected, controller,
      contentChanged(reset){invalidations.push(reset);controller.contentChanged();}, enabled: true, ready: true, canRefresh: () => controller.getSnapshot().access === "ready", beforeUpdate: () => false, accessChanged() { controller.conceal(); void controller.verify(); }, unavailable(confirmed) { if (confirmed) controller.deny(); } });
    return createElement("p", null, value);
  }
  const render = async () => act(async () => { root.render(createElement(StrictMode, null, createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId: "one", sessionId: "one", expiresAt: Date.now() + 60_000 } }, createElement(Probe)))); await flushWork(); });
  const settle = async (milliseconds = 130) => act(async () => { await new Promise(resolve => setTimeout(resolve, milliseconds)); await flushWork(); });
  t.after(async () => { await act(async () => root.unmount()); controller.stop(); dom.window.close(); for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); } });
  return { realtime, controller, reads, invalidations, render, settle, root, dom, page(value: RoomMessagePage) { currentPage = value; }, async room(value: string) { selected = value; await render(); } };
}

test("StrictMode subscribes with six bounded listeners including content, moderation and mention resets, catches up after ACK and cleans obsolete rooms", async t => {
  const view = await fixture(t); const ack = deferred<RoomSubscriptionAcknowledgement>(); view.realtime.acknowledge = () => ack.promise;
  await view.render(); assert.equal(view.realtime.eventCount, 6);
  assert.equal(view.realtime.events.get("chat:room:mentions-reset")?.size,1);
  assert.equal(view.realtime.events.get("chat:content-changed")?.size,1);
  const current = view.realtime.requests.at(-1)!; ack.resolve({ ok: true, ...current }); await view.settle();
  assert.deepEqual(view.reads, [{ after: "after-100" }]); assert(view.dom.window.document.body.textContent?.includes("Live updates connected"));
  await view.room(otherId); assert.equal(view.realtime.eventCount, 6); assert(view.realtime.removed.some(value => value.subscriptionId === current.subscriptionId));
  view.reads.length = 0;
  await act(async () => { view.realtime.emit("chat:room:changed", { version: 1, ...current }); await flushWork(); }); await view.settle();
  assert.equal(view.reads.length, 0);
  await act(async () => view.root.unmount()); assert.equal(view.realtime.eventCount, 0);
});

test("Strict Mode conceals every safeguarding reset immediately and coalesces the authority read",async t=>{
  const view=await fixture(t);
  await view.render();
  view.controller.setDraft("Unsent composer");
  await act(async()=>{
    for(let i=0;i<100;i++)view.realtime.emit("chat:content-changed",{version:1,reset:true});
    assert.deepEqual(view.invalidations,Array(100).fill(true));
    assert.equal(view.reads.length,0);
  });
  await view.settle();
  assert.equal(view.reads.length,1);
  assert.equal(view.controller.getSnapshot().draft,"Unsent composer");
  await act(async()=>view.root.unmount());
  view.realtime.emit("chat:content-changed",{version:1,reset:true});
  assert.equal(view.invalidations.length,100);assert.equal(view.realtime.eventCount,0);
});

test("duplicate/out-of-order room hints coalesce; reconnect catches up without another message", async t => {
  const view = await fixture(t); await view.render(); await view.settle(); view.reads.length = 0;
  const current = view.realtime.requests.at(-1)!; view.controller.setDraft("Draft stays in this conversation"); view.page(page(103));
  await act(async () => { for (let index = 0; index < 30; index++) {
    view.realtime.emit("chat:room:changed", { version: 1, ...current });
    view.realtime.emit("chat:content-changed", { version: 1, reset: false });
  } await flushWork(); });
  await view.settle(2_200); assert.equal(view.reads.length, 1); assert.equal(view.controller.getSnapshot().draft, "Draft stays in this conversation");
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-103");
  await act(async () => view.realtime.connection(false)); view.page(page(104));
  await act(async () => view.realtime.connection(true)); await view.settle(2_200);
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-104"); assert.equal(view.realtime.eventCount, 6);
});

for (const failure of ["null", "rejection"] as const) {
  test(`an original subscription ACK ${failure} cannot downgrade a newer authorised signal and successful catch-up`, async t => {
    const view = await fixture(t), ack = deferred<RoomSubscriptionAcknowledgement | null>();
    view.realtime.acknowledge = () => ack.promise;
    await view.render(); const current = view.realtime.requests.at(-1)!;
    await act(async () => view.realtime.emit("chat:room:changed", { version: 1, ...current }));
    await view.settle();
    assert.equal(view.reads.length, 1);
    assert(view.dom.window.document.body.textContent?.includes("Live updates connected"));
    await act(async () => { if (failure === "null") ack.resolve(null); else ack.reject(new Error("Original acknowledgement timed out")); await flushWork(); });
    assert(view.dom.window.document.body.textContent?.includes("Live updates connected"));
    assert.equal(view.controller.getSnapshot().access, "ready");
  });
}

test("an explicit current subscription access denial remains terminal after an earlier authorised signal", async t => {
  const view = await fixture(t), ack = deferred<RoomSubscriptionAcknowledgement | null>();
  view.realtime.acknowledge = () => ack.promise;
  await view.render(); const current = view.realtime.requests.at(-1)!;
  await act(async () => view.realtime.emit("chat:room:changed", { version: 1, ...current })); await view.settle();
  view.controller.setDraft("Protected draft");
  await act(async () => { ack.resolve({ ok: false, code: "NOT_AVAILABLE" }); await flushWork(); });
  assert.equal(view.controller.getSnapshot().access, "denied");
  assert.equal(view.controller.getSnapshot().draft, ""); assert.equal(view.controller.getSnapshot().messages.length, 0);
});

for (const code of ["UNAVAILABLE", "RATE_LIMITED", "INVALID_INPUT"] as const) {
  test(`temporary or invalid-input ${code} acknowledgement preserves authorised HTTP content and draft`, async t => {
    const view = await fixture(t);
    view.realtime.acknowledge = async () => ({ ok: false, code });
    view.controller.setDraft("Safe HTTP draft");
    await view.render();
    assert.equal(view.controller.getSnapshot().access, "ready");
    assert.equal(view.controller.getSnapshot().draft, "Safe HTTP draft");
    assert.equal(view.controller.getSnapshot().messages[0]?.body, "Body 100");
    assert.match(view.dom.window.document.body.textContent!, /temporarily unavailable/);
  });
}

test("a capacity acknowledgement retries on the same connection and catches up after capacity is released", async t => {
  const view = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let available = false;
  view.realtime.acknowledge = async value => available ? { ok: true, ...value } : { ok: false, code: "UNAVAILABLE" };
  view.controller.setDraft("Kept during capacity recovery");
  await view.render();
  const request = view.realtime.requests.at(-1)!;
  const count = view.realtime.requests.length;
  assert.equal(view.controller.getSnapshot().access, "ready");
  available = true;
  await act(async () => { t.mock.timers.tick(1_000); await flushWork(); t.mock.timers.tick(150); await flushWork(); });
  assert.equal(view.realtime.requests.length, count + 1);
  assert.deepEqual(view.realtime.requests.at(-1), request);
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-101");
  assert.equal(view.controller.getSnapshot().draft, "Kept during capacity recovery");
  assert.match(view.dom.window.document.body.textContent!, /Live updates connected/);
  await act(async () => view.root.unmount());
  const finalCount = view.realtime.requests.length;
  await act(async () => { t.mock.timers.tick(120_000); await flushWork(); });
  assert.equal(view.realtime.requests.length, finalCount); assert.equal(view.realtime.eventCount, 0);
});

test("realtime temporary recovery stops after five retries and foreground action can restart it", async t => {
  const view = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  view.realtime.acknowledge = async () => ({ ok: false, code: "UNAVAILABLE" });
  await view.render();
  const initial = view.realtime.requests.length;
  for (let count = 0; count < 7; count++) await act(async () => { t.mock.timers.tick(32_000); await flushWork(); });
  assert.equal(view.realtime.requests.length, initial + 5);
  await act(async () => { t.mock.timers.tick(120_000); await flushWork(); });
  assert.equal(view.realtime.requests.length, initial + 5);
  view.realtime.acknowledge = async value => ({ ok: true, ...value });
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flushWork(); t.mock.timers.tick(150); await flushWork(); });
  assert.equal(view.realtime.requests.length, initial + 6);
  assert.match(view.dom.window.document.body.textContent!, /Live updates connected/);
});

test("confirmed live access loss clears messages and draft and ignores a stale success acknowledgement", async t => {
  const view = await fixture(t); await view.render(); await view.settle(); view.controller.setDraft("Private draft");
  const current = view.realtime.requests.at(-1)!;
  await act(async () => view.realtime.emit("chat:room:unavailable", { version: 1, ...current, reason: "access" }));
  assert.equal(view.controller.getSnapshot().access, "denied"); assert.equal(view.controller.getSnapshot().draft, ""); assert.equal(view.controller.getSnapshot().messages.length, 0);
});

test("R45 StrictMode retires only established sources and ignores callbacks from a replaced connection", async t => {
  const view = await fixture(t);
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
  const quoted = page(101);
  view.page({...quoted,items:[{...quoted.items[0],replyTo:{status:"available",id:roomId,displayName:"Original sender",preview:"Sensitive quote",moderationRevision:"0"}}]});
  const tick = async (ms:number) => act(async()=>{t.mock.timers.tick(ms); await flushWork();});
  await view.render();
  await tick(150);
  const snapshot = view.controller.getSnapshot;
  assert.equal(snapshot().messages.at(-1)?.replyTo?.status,"available");
  assert.equal(view.reads.length,1);
  const original=view.realtime.requests.at(-1)!;
  const oldEvents=[...view.realtime.events.get("chat:room:changed")!];
  await act(async()=>view.realtime.connection(false));
  assert.equal(view.realtime.eventCount,0);
  assert.deepEqual(snapshot().messages.at(-1)?.replyTo,{status:"unavailable"});
  assert(!snapshot().quotesReady);
  const late=deferred<RoomSubscriptionAcknowledgement>();
  view.realtime.acknowledge=()=>late.promise;
  await act(async()=>view.realtime.connection(true));
  const replaced=view.realtime.requests.at(-1)!;
  await act(async()=>view.realtime.connection(false));
  view.realtime.acknowledge=async value=>({ok:true,...value});
  await act(async()=>view.realtime.connection(true));
  await act(async()=>{
    for(const callback of oldEvents)callback({version:1,...original});
    late.resolve({ok:true,...replaced}); await flushWork();
  });
  assert(!snapshot().quotesReady);
  assert.deepEqual(snapshot().messages.at(-1)?.replyTo,{status:"unavailable"});
  await tick(150); await tick(2100);
  assert.equal(view.reads.length,2);
  assert.equal(view.realtime.eventCount,6);
  assert.equal(snapshot().messages.at(-1)?.replyTo?.status,"available");
  await act(async()=>view.root.unmount());
  await tick(60000);
  assert.equal(view.reads.length,2); assert.equal(view.realtime.eventCount,0);
  assert.deepEqual(snapshot().messages.at(-1)?.replyTo,{status:"unavailable"});
});

for (const fault of [401, 403, 429, 200, 502, "network", "cancel"] as const)
test("an uncertain message send retains its operation after " + fault, async t => {
  const body = "Unconfirmed question", sent = { ...page(2).items[0], body, isOwnMessage: true };
  const attempts: unknown[] = [];
  const delayed = deferred<Response>();
  let generated = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/reconcile")) {
      const items = attempts.length >= 2 ? [sent] : [];
      return Response.json({ ok: true, result: {
        allowedIds: [], reset: false, page: { ...page(2), direction: "initial", items },
      } });
    }
    assert(url.endsWith("/messages"));
    attempts.push(JSON.parse(String(init.body)));
    if (attempts.length === 1) {
      if (fault === "cancel") return delayed.promise;
      if (fault === "network") throw new TypeError("offline");
      return new Response(fault === 200 ? "{" : fault === 502 ? "<html>Bad gateway</html>" : null,
        { status: fault, headers: { "Retry-After": "30" } });
    }
    return Response.json({ ok: true, result: { message: sent, idempotent: true } });
  });
  const c = createRoomChatController({ context: "context", departure: null },
    createRoomChatTransport(roomId, "context"), () => "request-" + ++generated);
  t.after(() => c.stop());
  await c.verify();
  c.setDraft(body);
  const sending = c.send();
  if (fault === "cancel") {
    c.conceal();
    delayed.resolve(Response.json({ ok: true, result: { message: sent, idempotent: false } }));
  }
  await sending;
  if (fault === "cancel") await c.verify();
  await flushWork();
  const state = c.getSnapshot();
  assert.equal(state.access, "ready");
  assert.equal(state.draft, body);
  assert.deepEqual(state.failed, [{ id: "request-1", body }]);
  assert.equal(state.sendCooldownUntil, null);
  assert.equal(state.rejected.length, 0);
  assert.equal(state.ownMessages.length, 0);
  const command = { clientMessageId: "request-1", body };
  assert.deepEqual(attempts, [command]);
  // The first send may already be durable. Confirm it once with the same ID.
  const retry = c.retry("request-1");
  await c.retry("request-1");
  await retry;
  assert.deepEqual(attempts, [command, command]);
  assert.equal(generated, 1);
  assert.equal(c.getSnapshot().failed.length, 0);
  assert.deepEqual([...c.getSnapshot().messages, ...c.getSnapshot().ownMessages].map(m => m.id), [sent.id]);
});
