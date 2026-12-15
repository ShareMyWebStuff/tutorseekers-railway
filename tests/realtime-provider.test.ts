import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode, useEffect, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { JSDOM } from "jsdom";
import { createRealtimeBindings, RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { createAuthInvalidationChannel, publishLocalAuthInvalidation, subscribeLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation";
import { connectionState, type RealtimeConnectionState } from "../src/lib/realtime/connection-state";
import type { RealtimeAuthentication } from "../src/lib/realtime/connection-controller";
import type { RealtimeEventMap } from "../src/lib/realtime/client";
import type { ServerToClientEvents } from "../shared/realtime";
import { UnreadCountBoundary } from "../src/components/messaging/unread-count-bindings";

type Events = { "test:updated": (payload: { value: number }) => void };
const bindings = createRealtimeBindings<Events>();
const authenticated: RealtimeAuthentication = { status: "authenticated", userId: "provider-user", sessionId: "provider-session", expiresAt: Date.now() + 3_600_000 };
const initial = connectionState("idle");

class Controller<Contract extends RealtimeEventMap<Contract> = Events> implements RealtimeReactController<Contract> {
  private state = initial;
  private authentication: RealtimeAuthentication = { status: "loading" };
  private key: string | null = null;
  private scope = 0;
  private running = false;
  readonly listeners = new Set<() => void>();
  readonly scopeListeners = new Set<() => void>();
  private readonly events = new Map<string, Set<(args: readonly unknown[]) => void>>();
  startCount = 0;
  stopCount = 0;
  authenticationUpdates = 0;
  reconnectCount = 0;
  suspensionCount = 0;
  recoveryCount = 0;
  activeConnections = 0;
  maximumConnections = 0;
  subscriptionCount = 0;

  private update(status: RealtimeConnectionState["status"]) {
    this.state = connectionState(status);
    for (const listener of this.listeners) listener();
  }
  private reconcile() {
    const connected = this.running && this.authentication.status === "authenticated";
    this.activeConnections = connected ? 1 : 0;
    this.maximumConnections = Math.max(this.maximumConnections, this.activeConnections);
    this.update(connected ? "connected" : this.authentication.status === "unauthenticated" ? "unauthenticated" : "idle");
  }
  start() { if (this.running) return; this.running = true; this.startCount++; this.reconcile(); }
  stop() { if (!this.running) return; this.running = false; this.stopCount++; this.reconcile(); }
  setAuthentication(authentication: RealtimeAuthentication) {
    this.authenticationUpdates++;
    if ((authentication.status === "loading" || authentication.status === "error") && this.authentication.status === "authenticated") return;
    const key = authentication.status === "authenticated" ? JSON.stringify([authentication.userId, authentication.sessionId]) : null;
    if (key !== this.key) {
      this.key = key;
      this.scope++;
      this.events.clear();
      for (const listener of this.scopeListeners) listener();
    }
    this.authentication = authentication;
    this.reconcile();
  }
  getSnapshot = () => this.state;
  getServerSnapshot = () => initial;
  subscribe = (callback: () => void) => { this.listeners.add(callback); return () => { this.listeners.delete(callback); }; };
  getScope = () => this.scope;
  subscribeScope = (callback: () => void) => { this.scopeListeners.add(callback); return () => { this.scopeListeners.delete(callback); }; };
  subscribeEvent<Event extends keyof Contract & string>(event: Event, callback: (...args: Parameters<Contract[Event]>) => void) {
    this.subscriptionCount++;
    const scope = this.scope;
    const listener = (args: readonly unknown[]) => {
      if (this.running && this.state.isConnected && scope === this.scope) callback(...args as Parameters<Contract[Event]>);
    };
    const listeners = this.events.get(event) ?? new Set();
    listeners.add(listener);
    this.events.set(event, listeners);
    return () => { listeners.delete(listener); if (listeners.size === 0 && this.events.get(event) === listeners) this.events.delete(event); };
  }
  emit<Event extends keyof Contract & string>(event: Event, ...args: Parameters<Contract[Event]>) { for (const listener of this.events.get(event) ?? []) listener(args); }
  capture(event: keyof Contract & string) { return [...this.events.get(event) ?? []]; }
  get eventListeners() { return [...this.events.values()].reduce((total, listeners) => total + listeners.size, 0); }
  reconnect() { this.reconnectCount++; this.reconcile(); }
  suspendForSignOut() { this.suspensionCount++; this.activeConnections = 0; this.update("unauthenticated"); }
  async recoverAfterSignOutFailure() { this.recoveryCount++; this.reconcile(); }
}

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { container, render: async (children: ReactNode) => { await act(async () => root.render(children)); }, window: dom.window };
}

function provider(controller: Controller, children: ReactNode, authentication: RealtimeAuthentication = authenticated) {
  return createElement(bindings.Provider, { controller, authentication }, children);
}

function Status() {
  const status = bindings.useRealtimeStatus();
  const realtime = bindings.useRealtime();
  return createElement("output", null, `${status.status}:${Object.keys(realtime).sort().join(",")}`);
}

test("provider renders its children during SSR without starting realtime work", () => {
  const controller = new Controller();
  const html = renderToString(provider(controller, createElement(Status)));
  assert.match(html, /idle:isConnected,reconnect/);
  assert.equal(controller.startCount, 0);
  assert.equal(controller.authenticationUpdates, 0);
});

test("loading, anonymous and authenticated consumers share one persistent controller", async (t) => {
  const fixtureDOM = await fixture(t);
  const controller = new Controller();
  await fixtureDOM.render(provider(controller, createElement("main", null, createElement(Status), createElement(Status)), { status: "loading" }));
  assert.equal(controller.activeConnections, 0);
  assert.match(fixtureDOM.container.textContent ?? "", /idle/);
  await fixtureDOM.render(provider(controller, createElement(Status), { status: "unauthenticated" }));
  assert.equal(controller.activeConnections, 0);
  await fixtureDOM.render(provider(controller, createElement(Status)));
  assert.equal(controller.activeConnections, 1);
  assert.equal(controller.startCount, 1);
  const updates = controller.authenticationUpdates;
  await fixtureDOM.render(provider(controller, createElement("section", null, "new route", createElement(Status)), { ...authenticated }));
  assert.equal(controller.startCount, 1);
  assert.equal(controller.authenticationUpdates, updates);
  assert.equal(controller.maximumConnections, 1);
  assert.match(fixtureDOM.container.textContent ?? "", /connected:isConnected,reconnect/);
});

test("Strict Mode and provider disposal leave one active owner and no subscribers", async (t) => {
  const fixtureDOM = await fixture(t);
  const controller = new Controller();
  function Consumer() { bindings.useRealtimeEvent("test:updated", () => undefined); return createElement(Status); }
  await fixtureDOM.render(createElement(StrictMode, null, provider(controller, createElement(Consumer))));
  assert.equal(controller.activeConnections, 1);
  assert.equal(controller.maximumConnections, 1);
  assert.equal(controller.eventListeners, 1);
  await fixtureDOM.render(null);
  assert.equal(controller.activeConnections, 0);
  assert.equal(controller.eventListeners, 0);
  assert.equal(controller.listeners.size, 0);
  assert.equal(controller.scopeListeners.size, 0);
  assert.equal(controller.startCount, controller.stopCount);
});

test("event consumers retain current callbacks without duplicate subscriptions", async (t) => {
  const fixtureDOM = await fixture(t);
  const controller = new Controller();
  const observed: string[] = [];
  function Consumer({ label }: { label: string }) {
    bindings.useRealtimeEvent("test:updated", (payload) => observed.push(`${label}:${payload.value}`));
    return null;
  }
  await fixtureDOM.render(provider(controller, createElement(Consumer, { label: "old" })));
  const subscriptions = controller.subscriptionCount;
  await fixtureDOM.render(provider(controller, createElement(Consumer, { label: "current" })));
  await act(async () => controller.emit("test:updated", { value: 7 }));
  assert.deepEqual(observed, ["current:7"]);
  assert.equal(controller.subscriptionCount, subscriptions);
  assert.equal(controller.eventListeners, 1);
  await act(async () => controller.reconnect());
  await act(async () => controller.emit("test:updated", { value: 8 }));
  assert.deepEqual(observed, ["current:7", "current:8"]);
  assert.equal(controller.eventListeners, 1);
});

test("removing one event consumer preserves the others", async (t) => {
  const fixtureDOM = await fixture(t);
  const controller = new Controller();
  const observed: string[] = [];
  function Consumer({ name }: { name: string }) { bindings.useRealtimeEvent("test:updated", () => observed.push(name)); return null; }
  const children = (second: boolean) => createElement("div", null, createElement(Consumer, { key: "first", name: "first" }), second && createElement(Consumer, { key: "second", name: "second" }));
  await fixtureDOM.render(provider(controller, children(true)));
  await act(async () => controller.emit("test:updated", { value: 1 }));
  assert.deepEqual(observed, ["first", "second"]);
  await fixtureDOM.render(provider(controller, children(false)));
  await act(async () => controller.emit("test:updated", { value: 2 }));
  assert.deepEqual(observed, ["first", "second", "first"]);
  assert.equal(controller.eventListeners, 1);
});

test("an account change rebinds event scope and obsolete callbacks cannot update it", async (t) => {
  const fixtureDOM = await fixture(t);
  const controller = new Controller();
  const observed: string[] = [];
  let obsolete: ReturnType<Controller["capture"]> = [];
  function Consumer({ account }: { account: string }) {
    bindings.useRealtimeEvent("test:updated", () => observed.push(account));
    useEffect(() => {
      // Child passive effects run before the provider's passive effects. An old
      // transport must already be retired when the new account has committed.
      if (account === "second") for (const callback of obsolete) callback([{ value: 0 }]);
    }, [account]);
    return null;
  }
  await fixtureDOM.render(provider(controller, createElement(Consumer, { account: "first" })));
  obsolete = controller.capture("test:updated");
  await fixtureDOM.render(provider(controller, createElement(Consumer, { account: "second" }), { status: "authenticated", userId: "second-user", sessionId: "second-session", expiresAt: Date.now() + 60_000 }));
  assert.deepEqual(observed, []);
  await act(async () => { for (const callback of obsolete) callback([{ value: 1 }]); controller.emit("test:updated", { value: 2 }); });
  assert.deepEqual(observed, ["second"]);
  assert.equal(controller.eventListeners, 1);
});

test("authentication lifecycle suspension precedes sign-out work and failure can recover", async (t) => {
  const fixtureDOM = await fixture(t);
  const controller = new Controller();
  const signals: string[] = [];
  let control: ReturnType<typeof bindings.useRealtimeAuthLifecycle> | undefined;
  function Consumer() { control = bindings.useRealtimeAuthLifecycle(); return null; }
  await fixtureDOM.render(createElement(bindings.Provider, { controller, authentication: authenticated, onAuthInvalidation: (action) => signals.push(action) }, createElement(Consumer)));
  await act(async () => control!.suspendForSignOut());
  assert.equal(controller.activeConnections, 0);
  assert.equal(controller.suspensionCount, 1);
  assert.deepEqual(signals, ["suspend"]);
  await act(async () => control!.recoverAfterSignOutFailure());
  assert.equal(controller.activeConnections, 1);
  assert.equal(controller.recoveryCount, 1);
  assert.deepEqual(signals, ["suspend", "revalidate"]);
});

test("hooks without a provider fail with a clear developer error", () => {
  assert.throws(() => renderToString(createElement(Status)), /inside RealtimeProvider/);
});

test("cross-tab invalidation shares only control categories and cleans its channels", async (t) => {
  await fixture(t);
  const received: string[] = [];
  let completed: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => { completed = resolve; });
  const first = createAuthInvalidationChannel(() => assert.fail("the sender must not receive its own signal"));
  const second = createAuthInvalidationChannel((action) => { received.push(action); if (received.length === 2) completed(); });
  t.after(() => { first.close(); second.close(); });
  first.publish("suspend");
  first.publish("revalidate");
  await Promise.race([settled, new Promise<never>((_resolve, reject) => { const timer = setTimeout(() => reject(new Error("Control channel timed out")), 2_000); timer.unref(); })]);
  assert.deepEqual(received, ["suspend", "revalidate"]);
  first.close(); first.close(); second.close();
});

test("same-document private-state suspension is synchronous, content-free and unsubscribable", async (t) => {
  await fixture(t);
  let privateState = "A draft belongs only to this document";
  const received: string[] = [];
  const stop = subscribeLocalAuthInvalidation((action) => { received.push(action); if (action === "suspend") privateState = ""; });
  const publisher = createAuthInvalidationChannel(() => assert.fail("A sender must not receive its own broadcast."));
  t.after(() => { stop(); publisher.close(); });
  publisher.publish("suspend");
  assert.equal(privateState, "", "Private state must clear before the auth mutation can settle.");
  assert.deepEqual(received, ["suspend"]);
  publishLocalAuthInvalidation("revalidate");
  assert.deepEqual(received, ["suspend", "revalidate"]);
  stop();
  publisher.publish("revalidate");
  assert.deepEqual(received, ["suspend", "revalidate"]);
  publisher.close();
});

test("navbar and account sign-out paths suspend before the API settles and preserve failure messages", async (t) => {
  const fixtureDOM = await fixture(t);
  let releaseSignOut: (response: Response) => void = () => undefined;
  const originalFetch = globalThis.fetch;
  const sessionData = { user: { id: "ui-user", name: "Member", email: "member@example.test", role: "tutor" }, session: { id: "ui-session", expiresAt: new Date(Date.now() + 3_600_000).toISOString() } };
  globalThis.fetch = async (input) => {
    const path = String(input);
    if (path.includes("sign-out")) return new Promise<Response>((resolve) => { releaseSignOut = resolve; });
    return Response.json(sessionData);
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const { NavbarAuthButton } = await import("../src/components/navbar-auth-button");
  const { AccountActions } = await import("../src/app/account/account-controls");
  for (const [component, failure] of [
    [createElement(NavbarAuthButton), "Sign out failed. Please try again."],
    [createElement(AccountActions, { googleEnabled: false, googleConnected: false }), "Sign-out failed. Please try again."],
  ] as const) {
    const controller = new Controller<ServerToClientEvents>();
    await fixtureDOM.render(createElement(RealtimeControllerProvider, { controller, authentication: authenticated }, createElement(UnreadCountBoundary, { identity: null, confirmSession: async () => null }, component)));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    const button = [...fixtureDOM.container.querySelectorAll("button")].find((element) => /sign out/i.test(element.textContent ?? ""));
    assert(button, "sign-out button should be available");
    await act(async () => button.dispatchEvent(new fixtureDOM.window.MouseEvent("click", { bubbles: true })));
    assert.equal(controller.suspensionCount, 1);
    assert.equal(controller.activeConnections, 0);
    await act(async () => { releaseSignOut(Response.json({ message: "Unavailable" }, { status: 503 })); await new Promise((resolve) => setTimeout(resolve, 10)); });
    assert.equal(controller.recoveryCount, 1);
    assert.match(fixtureDOM.container.textContent ?? "", new RegExp(failure.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    await fixtureDOM.render(null);
  }
});
