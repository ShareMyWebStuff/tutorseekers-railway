import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { EmailNotificationSettings } from "../src/components/email/notification-settings.js";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation.js";
import type { EmailNotificationPreference } from "../shared/email-notifications.js";
import { messagingExpectedUserHeader } from "../shared/messaging.js";

const initial: EmailNotificationPreference = { configured: true, eligible: true, emailVerified: true, emailNotificationsEnabled: false, version: "0", delayMinutes: 15 };
const flush = async () => { for (let index = 0; index < 4; index++) await new Promise<void>((resolve) => setImmediate(resolve)); };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((complete) => { resolve = complete; }); return { promise, resolve }; }
async function fixture(t: TestContext, value = initial) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/account", pretendToBeVisual: true });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, item] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: item });
  let current = value;
  const requests: { method: string; owner: string | null; body: unknown }[] = [];
  let respond: (method: string, owner: string | null, input: unknown) => Promise<Response> = async (method, _owner, input) => {
    if (method === "PATCH") { assert(input && typeof input === "object" && "emailNotificationsEnabled" in input); current = { ...current, emailNotificationsEnabled: input.emailNotificationsEnabled === true, version: String(BigInt(current.version) + 1n) }; }
    return Response.json(current);
  };
  const fetcher: typeof fetch = async (input, options) => {
    assert.equal(input, "/api/notifications/email/preferences", "The email setting must not fetch authentication, private message or browser push resources.");
    const method = options?.method ?? "GET", owner = new Headers(options?.headers).get(messagingExpectedUserHeader), body: unknown = options?.body ? JSON.parse(String(options.body)) : null;
    requests.push({ method, owner, body });
    return respond(method, owner, body);
  };
  t.mock.method(globalThis, "fetch", fetcher);
  const { createRoot } = await import("react-dom/client"), container = dom.window.document.getElementById("root")!, root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  const render = async (userId = "email-ui-a", sessionId = "email-ui-session-a") => { await act(async () => { root.render(createElement(EmailNotificationSettings, { accountUserId: userId, accountSessionId: sessionId })); await flush(); }); };
  const toggle = () => { const input = container.querySelector<HTMLInputElement>('[role="switch"]'); assert(input); return input; };
  const click = async () => { await act(async () => { toggle().click(); await flush(); }); };
  return { dom, container, requests, render, toggle, click, async settle() { await act(async () => flush()); }, value(next: EmailNotificationPreference) { current = next; }, respond(next: typeof respond) { respond = next; } };
}

test("actual email notification switch defaults off with configurable delay and independent privacy guidance", async (t) => {
  const view = await fixture(t, { ...initial, delayMinutes: 27 }); await view.render();
  assert.equal(view.toggle().checked, false); assert.equal(view.toggle().disabled, false);
  assert.equal(view.container.querySelector('section[aria-labelledby="email-notifications-heading"]') !== null, true);
  assert.match(view.container.textContent!, /haven't read after 27 minutes/); assert.match(view.container.textContent!, /separate from browser notifications and read receipts/);
  assert.equal(view.requests.length, 1); assert.equal(view.requests[0].method, "GET");
});

test("email switch waits for successful persistence and announces saving without inventing a confirmed preference", async (t) => {
  const view = await fixture(t), saved = deferred<Response>(); await view.render();
  view.respond(async (method) => method === "PATCH" ? saved.promise : Response.json(initial));
  await view.click(); assert.equal(view.toggle().checked, false); assert.equal(view.toggle().disabled, true); assert.match(view.container.textContent!, /Saving email notification setting/);
  assert.deepEqual(view.requests.at(-1)?.body, { emailNotificationsEnabled: true, version: "0" });
  await act(async () => { saved.resolve(Response.json({ ...initial, emailNotificationsEnabled: true, version: "1" })); await flush(); });
  assert.equal(view.toggle().checked, true); assert.equal(view.toggle().disabled, false); assert.match(view.container.textContent!, /Email notification setting saved/);
});

test("unverified and ineligible accounts see the reason and cannot opt in", async (t) => {
  const view = await fixture(t, { ...initial, emailVerified: false }); await view.render();
  assert.equal(view.toggle().disabled, true); assert.match(view.container.textContent!, /email address must be verified/); await view.click(); assert.equal(view.requests.length, 1);
  view.value({ ...initial, eligible: false });
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  assert.equal(view.toggle().disabled, true); assert.match(view.container.textContent!, /eligible adult accounts/);
});

test("saved opt-in can always be withdrawn after configuration, verification and eligibility become unavailable", async (t) => {
  const view = await fixture(t, { ...initial, configured: false, eligible: false, emailVerified: false, emailNotificationsEnabled: true }); await view.render();
  assert.equal(view.toggle().checked, true); assert.equal(view.toggle().disabled, false); await view.click();
  assert.equal(view.toggle().checked, false); assert.equal(view.toggle().disabled, true);
  assert.deepEqual(view.requests.at(-1)?.body, { emailNotificationsEnabled: false, version: "0" });
});

test("email preference conflict preserves confirmed state and requires an explicit refresh rather than replaying consent", async (t) => {
  const view = await fixture(t); await view.render();
  view.respond(async (method) => method === "PATCH" ? Response.json({}, { status: 409 }) : Response.json({ ...initial, version: "8" }));
  await view.click(); assert.equal(view.toggle().checked, false); assert.match(view.container.querySelector('[role="alert"]')!.textContent!, /Refresh and try again/);
  assert.equal(view.requests.filter((request) => request.method === "GET").length, 1);
  const button = [...view.container.querySelectorAll("button")].find((item) => item.textContent === "Refresh email notification settings"); assert(button);
  await act(async () => { button.click(); await flush(); });
  assert.equal(view.requests.filter((request) => request.method === "GET").length, 2); assert.equal(view.requests.filter((request) => request.method === "PATCH").length, 1); assert.equal(view.toggle().checked, false);
});

test("a late account-A save cannot replace account-B preference or success feedback", async (t) => {
  const view = await fixture(t), old = deferred<Response>(); await view.render();
  view.respond(async (method, owner) => method === "PATCH" && owner === "email-ui-a" ? old.promise : Response.json(initial));
  await view.click(); await view.render("email-ui-b", "email-ui-session-b");
  assert.equal(view.toggle().checked, false);
  await act(async () => { old.resolve(Response.json({ ...initial, emailNotificationsEnabled: true, version: "999" })); await flush(); });
  assert.equal(view.toggle().checked, false); assert.doesNotMatch(view.container.textContent!, /Email notification setting saved/);
  assert.equal(view.requests.at(-1)?.owner, "email-ui-b");
});

test("auth suspension immediately removes email preference state and old results cannot restore it", async (t) => {
  const view = await fixture(t, { ...initial, emailNotificationsEnabled: true }); await view.render();
  assert.equal(view.toggle().checked, true);
  await act(async () => { publishLocalAuthInvalidation("suspend"); await flush(); });
  assert.equal(view.toggle().checked, false); assert.equal(view.toggle().disabled, true); assert.doesNotMatch(view.container.textContent!, /enabled for your account/);
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); }); assert.equal(view.requests.length, 1);
  view.value(initial);
  await act(async () => { publishLocalAuthInvalidation("revalidate"); await flush(); }); assert.equal(view.requests.length, 2); assert.equal(view.toggle().checked, false); assert.equal(view.toggle().disabled, false);
});

test("visible focus refreshes changes from another device with one active request and no polling", async (t) => {
  const view = await fixture(t), pending = deferred<Response>(); view.respond(async () => pending.promise);
  await view.render();
  await act(async () => { for (let index = 0; index < 5; index++) view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  assert.equal(view.requests.length, 1);
  await act(async () => { pending.resolve(Response.json(initial)); await flush(); });
  view.respond(async () => Response.json({ ...initial, emailNotificationsEnabled: true, version: "2" }));
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  assert.equal(view.requests.length, 2); assert.equal(view.toggle().checked, true);
});
