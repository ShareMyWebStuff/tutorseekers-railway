import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { ServerToClientEvents } from "../shared/realtime/index.js";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings.js";
import { connectionState } from "../src/lib/realtime/connection-state.js";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation.js";
import { useUnreadMessageCount } from "../src/hooks/messaging/use-unread-count.js";

async function until(condition: () => boolean, message: string) { const deadline = Date.now() + 4000; while (!condition()) { assert(Date.now() < deadline, message); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); }); } }

test("the real Better Auth unread adapter shares routine authentication and confirms suspended ownership only once", async (t) => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/dashboard" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  let sessionReads = 0; let countReads = 0; let holdAuthentication = false; let nextCountStatus = 200;
  let releaseAuthentication!: () => void;
  const authenticationGate = new Promise<void>((resolve) => { releaseAuthentication = resolve; });
  const member = { user: { id: "adapter-member", name: "Fictional member", email: "fixture@example.test", role: "student" }, session: { id: "adapter-session", expiresAt: new Date(Date.now() + 3600_000).toISOString() } };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, options: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, dom.window.location.origin);
    if (url.pathname === "/api/auth/get-session") { sessionReads++; if (holdAuthentication) await authenticationGate; return Response.json(member); }
    if (url.pathname === "/api/messaging/sync") { const headers = typeof input === "object" && input instanceof Request ? input.headers : new Headers(options.headers); return Response.json({ version: 1, nextCursor: "fixture-current", hasMore: false, requiresFullSync: !headers.has("X-Messaging-Sync-Cursor"), changes: [] }); }
    if (url.pathname === "/api/messaging/unread-count") { countReads++; const status = nextCountStatus; nextCountStatus = 200; return status === 200 ? Response.json({ unreadMessages: "7", unreadConversations: "2" }) : Response.json({ error: { code: "AUTHENTICATION_REQUIRED", message: "Sign in again." } }, { status }); }
    throw new Error("Unexpected fixture HTTP route");
  });
  const { createRoot } = await import("react-dom/client");
  const { UnreadMessageCountProvider } = await import("../src/components/messaging/unread-count-provider.js");
  const state = connectionState("disabled"); const noop = () => undefined;
  const realtime: RealtimeReactController<ServerToClientEvents> = { start: noop, stop: noop, setAuthentication: noop, reconnect: noop, suspendForSignOut: noop, recoverAfterSignOutFailure: async () => undefined, getSnapshot: () => state, getServerSnapshot: () => state, subscribe: () => noop, getScope: () => 0, subscribeScope: () => noop, subscribeEvent: () => noop };
  function Consumer() { const { unreadMessages, refresh } = useUnreadMessageCount(); return createElement("button", { onClick: refresh }, unreadMessages ?? "unknown"); }
  const container = dom.window.document.getElementById("root")!; const root = createRoot(container);
  t.after(async () => { releaseAuthentication(); await act(async () => root.unmount()); await new Promise((resolve) => setTimeout(resolve, 1100)); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  await act(async () => root.render(createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", ...member.session, userId: member.user.id, sessionId: member.session.id, expiresAt: Date.now() + 3600_000 } }, createElement(UnreadMessageCountProvider, null, createElement(Consumer)))));
  await until(() => container.textContent === "7", "The authoritative authenticated count did not load.");
  const baseline = sessionReads;
  await act(async () => { for (let index = 0; index < 50; index++) publishLocalAuthInvalidation("revalidate"); });
  await until(() => countReads >= 2, "Routine auth invalidations did not reconcile the shared count.");
  assert.equal(sessionReads, baseline, "An already confirmed session must not create a parallel auth-refetch storm.");
  holdAuthentication = true;
  await act(async () => { publishLocalAuthInvalidation("suspend"); for (let index = 0; index < 50; index++) publishLocalAuthInvalidation("revalidate"); });
  assert.equal(container.textContent, "unknown");
  await until(() => sessionReads > baseline, "Suspension recovery did not require fresh authentication.");
  assert.equal(sessionReads, baseline + 1, "Concurrent recovery signals must share one fresh confirmation.");
  holdAuthentication = false; releaseAuthentication();
  await until(() => container.textContent === "7", "Fresh same-session confirmation did not restore the count.");
  assert.equal(sessionReads, baseline + 1, "A fresh matching identity must not fetch the session atom again.");
  nextCountStatus = 401; const before401 = countReads;
  await act(async () => container.querySelector("button")!.click());
  await until(() => countReads >= before401 + 2 && container.textContent === "7", "A401 did not confirm ownership and retry once.");
  assert.equal(sessionReads, baseline + 2);
});
