import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { createNotificationTabCoordinator } from "../src/lib/chat-rooms/client/notification-tabs";

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function fixture(t: TestContext) {
  const channels = new Set<Channel>(), lockNames = new Set<string>();
  class Channel {
    private listeners = new Set<(event: { data: unknown }) => void>();
    constructor(readonly name: string) { channels.add(this); }
    addEventListener(_event: string, listener: (event: { data: unknown }) => void) { this.listeners.add(listener); }
    removeEventListener(_event: string, listener: (event: { data: unknown }) => void) { this.listeners.delete(listener); }
    postMessage(data: unknown) { for (const other of channels) if (other !== this && other.name === this.name) queueMicrotask(() => { for (const listener of other.listeners) listener({ data }); }); }
    close() { channels.delete(this); this.listeners.clear(); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, writable: true, value: Channel });
  const windows: JSDOM[] = [], controllers: ReturnType<typeof createNotificationTabCoordinator>[] = [];
  let serial = 0, now = 0;
  const timers = new Map<number, { at: number; callback(): void }>();
  t.mock.method(globalThis, "setTimeout", ((callback: () => void, delay: number) => { const id = ++serial; timers.set(id, { at: now + delay, callback }); return id; }) as unknown as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout);
  const locks = { async request(name: string, _options: object, callback: (lock: object | null) => Promise<void>) { if (lockNames.has(name)) return callback(null); lockNames.add(name); try { await callback({}); } finally { lockNames.delete(name); } } };
  const add = (accountId = "fictional-account", supported = true) => {
    const dom = new JSDOM("<html><body></body></html>", { url: "http://localhost:3000" }); windows.push(dom);
    if (supported) Object.defineProperty(dom.window.navigator, "locks", { configurable: true, value: locks });
    let eligible = true; const ownership: boolean[] = [];
    const controller = createNotificationTabCoordinator({ accountId, eligible: () => eligible, ownership: value => ownership.push(value), window: dom.window as unknown as Window }); controllers.push(controller);
    return { controller, ownership, eligibility: (value: boolean, refresh = true) => { eligible = value; if (refresh) controller.refresh(); } };
  };
  const tick = async (ms: number) => { const end = now + ms; for (;;) { const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; timers.delete(next[0]); now = next[1].at; next[1].callback(); await flush(); } now = end; await flush(); };
  t.after(async () => { controllers.forEach(controller => controller.close()); await flush(); windows.forEach(window => window.window.close()); if (previous) Object.defineProperty(globalThis, "BroadcastChannel", previous); else Reflect.deleteProperty(globalThis, "BroadcastChannel"); });
  return { add, channels, timers, lockNames, tick };
}
test("simultaneous same-account tabs have exactly one owner and one presentation claim", async t => {
  const f = fixture(t), a = f.add(), b = f.add(); await flush(); assert.equal(Number(a.controller.isOwner()) + Number(b.controller.isOwner()), 1); assert(a.controller.claim("opaque-message-event")); assert(!b.controller.claim("opaque-message-event")); await flush(); assert.equal(a.controller.diagnostics().retained, 1); assert.equal(b.controller.diagnostics().retained, 1);
});
test("hiding the owner transfers ownership and keeps processed-event and sound fences", async t => {
  const f = fixture(t), a = f.add(), b = f.add(); await flush(); assert(a.controller.claim("opaque-event")); assert(a.controller.claimSound()); await flush(); a.eligibility(false); await flush(); await f.tick(250); assert(!a.controller.isOwner()); assert(b.controller.isOwner()); assert(!b.controller.claim("opaque-event")); assert(!b.controller.claimSound()); assert(b.controller.claim("new-opaque-event"));
});
test("closing the owner releases its lock and a new account is separately scoped", async t => {
  const f = fixture(t), a = f.add(), b = f.add(), unrelated = f.add("different-account"); await flush(); assert(unrelated.controller.isOwner()); assert(a.controller.claim("private-opaque-event")); await flush(); assert.equal(unrelated.controller.diagnostics().retained, 0); a.controller.close(); await flush(); await f.tick(250); assert(b.controller.isOwner()); assert(!b.controller.claim("private-opaque-event"));
});
test("unsupported coordination fails safely without adding timers or owning delivery", async t => {
  const f = fixture(t), a = f.add("unsupported-account", false); await flush(); assert(!a.controller.isOwner()); assert(!a.controller.claim("event")); assert.equal(a.controller.diagnostics().timer, 0); a.controller.close(); assert.equal(f.channels.size, 0);
});
test("complete cleanup removes channels, retry timers, locks and retained identifiers", async t => {
  const f = fixture(t), a = f.add(), b = f.add(); await flush(); a.controller.claim("event"); a.controller.close(); b.controller.close(); await flush(); await f.tick(1000); assert.equal(f.channels.size, 0); assert.equal(f.lockNames.size, 0); assert.equal(f.timers.size, 0); for (const tab of [a, b]) { const d = tab.controller.diagnostics(); assert.equal(d.retained, 0); assert.equal(d.timer, 0); assert.equal(d.channel, 0); assert(!d.owned); assert(!d.requesting); }
});
test("wall clock jumps cannot retire processed IDs or permit duplicate cross-tab sounds", async t => {
  const f = fixture(t), a = f.add(), b = f.add(); await flush();
  assert(a.controller.claim("opaque-event-before-clock-change")); assert(a.controller.claimSound()); await flush();
  t.mock.method(Date, "now", () => 8000000000000);
  assert(!a.controller.claim("opaque-event-before-clock-change")); assert(!a.controller.claimSound());
  a.eligibility(false); await flush(); await f.tick(250);
  assert(b.controller.isOwner()); assert(!b.controller.claim("opaque-event-before-clock-change")); assert(!b.controller.claimSound());
  t.mock.method(Date, "now", () => -8000000000000);
  assert(!b.controller.claimSound());
});

test("sound rechecks current visibility before the delayed ownership listener can run", async t => {
  const f = fixture(t), a = f.add(); await flush();
  assert(a.controller.isOwner());
  a.eligibility(false, false);
  assert(a.controller.diagnostics().owned, "The ownership listener has deliberately not run yet.");
  assert.equal(a.controller.claimSound(), false, "Hidden or unfocused state must stop sound immediately.");
  a.eligibility(true, false);
  assert(a.controller.claimSound(), "A suppressed hidden attempt must not consume the sound allowance.");
});
