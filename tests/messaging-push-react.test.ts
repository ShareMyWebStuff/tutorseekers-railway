import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, type ReactNode } from "react";
import { JSDOM } from "jsdom";
import { PushControllerProvider } from "../src/components/push/push-provider.js";
import { NotificationSettings } from "../src/components/push/notification-settings.js";
import { deferredPush, flushPush, pushFixture } from "./messaging-push-client-fixture.js";

async function domFixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://tutorseekers.example.test/account" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!; const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  return { container, render: async (children: ReactNode) => { await act(async () => root.render(children)); }, button(text: string) { const button = [...container.querySelectorAll("button")].find((item) => item.textContent === text); assert(button); return button; } };
}
function settings(controller: ReturnType<typeof pushFixture>["controller"], owner = "fixture-user", shown = owner) { return createElement(PushControllerProvider, { controller, userId: owner }, createElement(NotificationSettings, { accountUserId: shown })); }

test("the actual Notifications form separates account consent from the explicit browser permission gesture", async (t) => {
  const view = await domFixture(t), value = pushFixture(t); await value.ready(); await view.render(settings(value.controller));
  assert.match(view.container.textContent!, /Notifications won’t show message contents or who sent them/);
  assert.equal(value.calls.permission, 0);
  const account = view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!; assert.equal(account.checked, false);
  assert.equal(view.button("Enable notifications on this device").disabled, true);
  await act(async () => { account.click(); await flushPush(); });
  assert.equal(account.checked, true); assert.equal(value.calls.permission, 0);
  const decision = deferredPush<NotificationPermission>(); t.mock.method(value.browser, "requestPermission", () => { value.calls.permission++; return decision.promise; });
  await act(async () => { view.button("Enable notifications on this device").click(); assert.equal(value.calls.permission, 1); await flushPush(); });
  assert.match(view.container.textContent!, /Enabling notifications/); assert.equal(value.calls.register, 0);
  await act(async () => { value.local.permission = "granted"; decision.resolve("granted"); await flushPush(); });
  assert.match(view.container.textContent!, /Notifications are enabled on this device/); assert.equal(value.calls.register, 1);
  assert.equal(view.button("Disable notifications on this device").disabled, false);
});

test("unsupported devices retain normal account settings and explain the capability without a prompt", async (t) => {
  const view = await domFixture(t), value = pushFixture(t); value.local.supported = false; await value.ready();
  await view.render(createElement("div", null, settings(value.controller), createElement("a", { href: "/messages" }, "Continue messaging")));
  assert.match(view.container.textContent!, /Browser notifications aren’t supported/); assert.equal(value.calls.permission, 0);
  assert.equal(view.container.querySelector('a[href="/messages"]')?.textContent, "Continue messaging");
  assert.equal([...view.container.querySelectorAll("button")].some((button) => button.textContent === "Enable notifications on this device"), false);
  assert.equal(view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled, false, "account-wide consent is distinct from this browser's capabilities");
});

test("an under-18 account sees a disabled setting and cannot reach a permission request", async (t) => {
  const view = await domFixture(t), value = pushFixture(t, { eligible: false }); await value.ready(); await view.render(settings(value.controller));
  assert.equal(view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled, true);
  assert.match(view.container.textContent!, /only available to eligible adult accounts/);
  assert.equal(view.button("Enable notifications on this device").disabled, true); assert.equal(value.calls.permission, 0);
});

test("declined native permission renders browser guidance without falsely claiming device registration", async (t) => {
  const view = await domFixture(t), value = pushFixture(t, { browserNotificationsEnabled: true }); value.local.permission = "denied"; await value.ready(); await view.render(settings(value.controller));
  assert.match(view.container.textContent!, /Notifications are blocked in your browser settings/);
  assert.doesNotMatch(view.container.textContent!, /Notifications are enabled on this device/);
  assert.equal(value.calls.permission, 0); assert.equal(value.calls.register, 0); assert.equal(value.controller.getSnapshot().status?.browserNotificationsEnabled, true);
});

test("a shared-version conflict is announced and requires explicit refresh without repeating the opt-in", async (t) => {
  const view = await domFixture(t), value = pushFixture(t); await value.ready(); await view.render(settings(value.controller)); value.server.status = { ...value.server.status, version: "8" };
  await act(async () => { view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); await flushPush(); });
  assert.match(view.container.querySelector('[role="alert"]')!.textContent!, /Refresh/); assert.equal(value.calls.preference, 1); assert.equal(value.calls.permission, 0);
  await act(async () => { view.button("Refresh notification settings").click(); await flushPush(); });
  assert.equal(value.controller.getSnapshot().status?.version, "8"); assert.equal(value.calls.preference, 1); assert.equal(value.controller.getSnapshot().status?.browserNotificationsEnabled, false);
});

test("cached account A markup cannot display account B notification ownership", async (t) => {
  const view = await domFixture(t), value = pushFixture(t); await value.registered();
  await view.render(settings(value.controller, "account-b", "account-a"));
  assert.doesNotMatch(view.container.textContent!, /Notifications are enabled on this device/);
  assert.equal(view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled, true);
  assert.match(view.container.textContent!, /Notification settings are not available yet/);
});
