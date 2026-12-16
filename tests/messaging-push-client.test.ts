import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createPushClient } from "../src/lib/push/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { createPushController } from "../src/lib/push/client/controller.js";
import { clearPushBeforeAuthenticationChange, registerPushAuthenticationCleanup } from "../src/lib/push/client/auth-cleanup.js";
import { deferredPush, flushPush, nativeSubscription, ownerToken, pushFixture, pushStatus } from "./messaging-push-client-fixture.js";

test("default account load and routine refresh never prompt or create a subscription", async (t) => {
  const value = pushFixture(t); await value.ready();
  assert.equal(value.controller.getSnapshot().status?.browserNotificationsEnabled, false);
  assert.equal(value.controller.getSnapshot().device, "unregistered");
  await value.controller.refresh(); await value.controller.resume();
  assert.equal(value.calls.status, 1); assert.equal(value.calls.permission, 0); assert.equal(value.calls.nativeSubscribe, 0); assert.equal(value.calls.register, 0);
});

test("account consent and explicit gesture permission are separate operations", async (t) => {
  const value = pushFixture(t); await value.ready();
  await value.controller.setAccountEnabled(true);
  assert.equal(value.calls.permission, 0); assert.equal(value.calls.nativeSubscribe, 0);
  const permission = deferredPush<NotificationPermission>();
  t.mock.method(value.browser, "requestPermission", () => { value.calls.permission++; return permission.promise; });
  const enabled = value.controller.enableDevice();
  assert.equal(value.calls.permission, 1, "permission must be called before returning from the gesture");
  assert.equal(value.calls.register, 0);
  value.local.permission = "granted"; permission.resolve("granted"); await enabled;
  assert.equal(value.controller.getSnapshot().device, "registered"); assert.equal(value.local.owner.generation, value.server.generation);
  assert.equal(value.calls.nativeSubscribe, 1); assert.equal(value.calls.register, 1);
});

test("declined permission leaves account consent intact without registration or another automatic prompt", async (t) => {
  const value = pushFixture(t, { browserNotificationsEnabled: true }); await value.ready();
  t.mock.method(value.browser, "requestPermission", async () => { value.calls.permission++; value.local.permission = "denied"; return "denied"; });
  await value.controller.enableDevice(); await value.controller.refresh(true);
  assert.equal(value.controller.getSnapshot().capability.permission, "denied"); assert.equal(value.controller.getSnapshot().status?.browserNotificationsEnabled, true);
  assert.equal(value.calls.permission, 1); assert.equal(value.calls.nativeSubscribe, 0); assert.equal(value.calls.register, 0);
});

test("unsupported and ineligible browsers cannot request permission or register through the controller", async (t) => {
  const unsupported = pushFixture(t, { browserNotificationsEnabled: true }); unsupported.local.supported = false; await unsupported.ready(); await unsupported.controller.enableDevice();
  const minor = pushFixture(t, { eligible: false }); await minor.ready(); await minor.controller.enableDevice();
  assert.equal(unsupported.calls.permission + minor.calls.permission, 0); assert.equal(unsupported.calls.register + minor.calls.register, 0);
  assert.equal(minor.controller.getSnapshot().status?.eligible, false);
});

test("current device removal preserves other devices and saves its rotated tombstone for explicit re-enablement", async (t) => {
  const value = pushFixture(t); value.server.otherDevices = 2; await value.registered();
  const previous = value.server.generation;
  await value.controller.disableDevice();
  assert.equal(value.controller.getSnapshot().status?.deviceCount, 2); assert.equal(value.controller.getSnapshot().status?.browserNotificationsEnabled, true);
  assert.equal(value.local.owner.generation, null); assert.equal(value.local.owner.lastGeneration, value.server.generation); assert.notEqual(value.local.owner.lastGeneration, previous);
  await value.controller.enableDevice(); assert.equal(value.controller.getSnapshot().device, "registered"); assert.equal(value.calls.register, 2);
});

test("account-wide disablement removes the current local owner and all server devices", async (t) => {
  const value = pushFixture(t); value.server.otherDevices = 3; await value.registered();
  await value.controller.disableAll();
  assert.equal(value.controller.getSnapshot().status?.browserNotificationsEnabled, false); assert.equal(value.controller.getSnapshot().status?.deviceCount, 0);
  assert.equal(value.local.owner.generation, null); assert.equal(value.local.owner.ownerToken, null); assert.equal(value.local.owner.lastGeneration, value.server.generation); assert.equal(value.local.subscription, null);
});

test("browser permission revocation is observed immediately without waiting for the lifecycle throttle", async (t) => {
  const value = pushFixture(t); await value.registered();
  value.local.permission = "denied";
  await value.controller.refresh();
  assert.equal(value.controller.getSnapshot().device, "unregistered"); assert.equal(value.local.owner.generation, null); assert.equal(value.server.registered, false); assert.equal(value.calls.permission, 1);
});

test("a changed public key retires the old local generation and requires explicit native renewal", async (t) => {
  const value = pushFixture(t); await value.registered(); value.server.status = { ...value.server.status, vapidPublicKey: "D".repeat(87) };
  await value.controller.refresh(true); assert.equal(value.controller.getSnapshot().device, "unregistered");
  await value.controller.enableDevice(); assert.equal(value.controller.getSnapshot().device, "registered"); assert.equal(value.calls.nativeSubscribe, 2); assert.equal(value.calls.permission, 1);
});

test("an already consented native replacement reconciles once while another account never inherits ownership", async (t) => {
  const value = pushFixture(t); await value.registered();
  value.local.owner = { ...value.local.owner, revision: randomUUID(), generation: null, renewal: true };
  value.local.subscription = { ...nativeSubscription, endpoint: nativeSubscription.endpoint + "-replacement" };
  await value.controller.refresh(true); assert.equal(value.calls.register, 2); assert.equal(value.calls.permission, 1);
  value.server.status = { ...value.server.status, ownerToken: "b".repeat(64) };
  value.server.registered = false; value.server.generation = null;
  value.local.owner = { ...value.local.owner, revision: randomUUID(), generation: null, renewal: true };
  await value.controller.refresh(true); assert.equal(value.calls.register, 2); assert.equal(value.controller.getSnapshot().device, "unregistered");
});

test("a held old registration cannot install after suspension or overwrite a new browser owner", async (t) => {
  const value = pushFixture(t, { browserNotificationsEnabled: true }); await value.ready();
  const held = deferredPush<ReturnType<typeof pushStatus>>(); let started = false;
  value.api.register = async () => { started = true; return held.promise; };
  const enabling = value.controller.enableDevice(); await flushPush(); assert.equal(started, true);
  await value.controller.suspend();
  const generation = randomUUID(); value.local.owner = { ...value.local.owner, revision: randomUUID(), ownerToken: "b".repeat(64), generation, lastGeneration: generation };
  held.resolve(pushStatus({ browserNotificationsEnabled: true, currentDevice: { registrationId: randomUUID(), generation: randomUUID() } })); await enabling;
  assert.equal(value.calls.install, 0); assert.equal(value.local.owner.generation, generation); assert.equal(value.local.owner.ownerToken, "b".repeat(64)); assert.equal(value.controller.getSnapshot().suspended, true);
});

test("a new authenticated document validates native replacement once without reliable subscription-change events", async (t) => {
  const value = pushFixture(t); await value.registered(); value.controller.dispose();
  value.local.subscription = { ...nativeSubscription, endpoint: nativeSubscription.endpoint + "-renewed-without-event" };
  const current = createPushController({ api: value.api, browser: value.browser, now: () => value.local.now }); t.after(() => current.dispose());
  current.start(); await flushPush();
  assert.equal(value.calls.register, 2); assert.equal(value.calls.permission, 1); assert.equal(current.getSnapshot().device, "registered");
  await current.refresh(true); assert.equal(value.calls.register, 2, "unchanged native state must not cause another registration request");
});

test("late disposal cleanup of account A cannot discover and clear account B's fresh native ownership", async (t) => {
  const value = pushFixture(t); await value.registered(); value.controller.dispose();
  const generation = randomUUID();
  value.local.owner = { ...value.local.owner, revision: randomUUID(), generation, lastGeneration: generation, ownerToken: "b".repeat(64) };
  value.local.subscription = { ...nativeSubscription, endpoint: nativeSubscription.endpoint + "-account-b", keys: { ...nativeSubscription.keys, auth: "d".repeat(22) } };
  await value.controller.suspend();
  assert.equal(value.local.owner.generation, generation); assert.equal(value.local.owner.ownerToken, "b".repeat(64));
  assert.equal(value.local.subscription?.keys.auth, "d".repeat(22));
});

test("ordinary document disposal preserves its registered browser for closed-tab delivery", async (t) => {
  const value = pushFixture(t); await value.registered(); const generation = value.local.owner.generation;
  value.controller.dispose(); await flushPush();
  assert.equal(value.server.registered, true); assert.equal(value.local.owner.generation, generation); assert.notEqual(value.local.subscription, null);
  assert.equal(value.calls.clear + value.calls.remove + value.calls.nativeUnsubscribe, 0);
});

test("stale preference versions require refresh and never automatically repeat an opt-in", async (t) => {
  const value = pushFixture(t); await value.ready(); value.server.status = { ...value.server.status, version: "2" };
  await value.controller.setAccountEnabled(true);
  assert.match(value.controller.getSnapshot().error!, /Refresh/); assert.equal(value.calls.preference, 1); assert.equal(value.server.status.browserNotificationsEnabled, false);
  await value.controller.refresh(true); assert.equal(value.controller.getSnapshot().status?.version, "2"); assert.equal(value.calls.preference, 1);
});

test("lifecycle work is coalesced and has no autonomous retry or permission loop", async (t) => {
  const value = pushFixture(t); await value.ready(); const held = deferredPush<ReturnType<typeof pushStatus>>();
  value.api.status = async () => { value.calls.status++; return held.promise; };
  value.local.now = 60_000;
  const first = value.controller.refresh(); await flushPush(); await value.controller.refresh(); await value.controller.refresh();
  assert.equal(value.calls.status, 2);
  held.resolve(pushStatus()); await first; await flushPush(); assert.equal(value.calls.status, 2); assert.equal(value.calls.permission, 0);
});

test("auth cleanup waits for the local generation clear before allowing credential mutation", async (t) => {
  const value = pushFixture(t); await value.registered();
  const released = deferredPush<void>(); const nativeClear = value.browser.clear;
  t.mock.method(value.browser, "clear", async (...args: Parameters<typeof nativeClear>) => { await released.promise; return nativeClear(...args); });
  const unregister = registerPushAuthenticationCleanup(value.controller.suspend); t.after(unregister);
  let nextAuthentication = false;
  const transition = clearPushBeforeAuthenticationChange().then(() => { nextAuthentication = true; });
  await flushPush(); assert.equal(nextAuthentication, false); assert.equal(value.controller.getSnapshot().suspended, true);
  released.resolve(); await transition;
  assert.equal(nextAuthentication, true); assert.equal(value.local.owner.generation, null); assert.equal(value.server.registered, false);
});

test("push HTTP validates minimal status and preserves origin, scope, no-store and device-header privacy", async (t) => {
  const deviceId = randomUUID(), generation = randomUUID();
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "/api/notifications/push/status"); assert.equal(options.cache, "no-store"); assert.equal(options.credentials, "same-origin");
    const headers = new Headers(options.headers); assert.equal(headers.get("X-Messaging-Expected-User"), "fictional-user"); assert.equal(headers.get("X-Messaging-Expected-Session"), "fictional-session"); assert.equal(headers.get("X-Push-Device-Id"), deviceId); assert.equal(headers.get("X-Push-Subscription-Generation"), generation);
    return Response.json(pushStatus());
  });
  const result = await createPushClient({ userId: "fictional-user", sessionId: "fictional-session" }).status({ deviceId, generation }); assert.equal(result.ownerToken, ownerToken);
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...pushStatus(), endpoint: nativeSubscription.endpoint }));
  await assert.rejects(createPushClient({ userId: "fictional-user", sessionId: "fictional-session" }).status(), (error) => error instanceof MessagingClientError && error.status === 503);
});

for (const phase of ["fetch", "body"] as const) {
  test(`the complete push ${phase} request times out and rejects an ignored adapter's late result`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fetched = deferredPush<Response>(), body = deferredPush<unknown>(); let signal: AbortSignal | undefined;
    const response = Response.json(pushStatus());
    if (phase === "body") Object.defineProperty(response, "json", { value: () => body.promise });
    t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => { signal = options.signal ?? undefined; return phase === "fetch" ? fetched.promise : response; });
    const pending = createPushClient({ userId: "fictional-user", sessionId: "fictional-session" }).status();
    const rejection = assert.rejects(pending, (error) => error instanceof MessagingClientError && error.status === 503);
    await flushPush(); t.mock.timers.tick(12_000); await rejection; assert.equal(signal?.aborted, true);
    fetched.resolve(response); body.resolve(pushStatus()); await flushPush();
  });
}

test("a push registration429 releases its body and preserves its full independent deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 }); let registrations = 0, releases = 0;
  const deviceId = randomUUID();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/status")) return Response.json(pushStatus());
    registrations++;
    return registrations === 1 ? new Response(new ReadableStream({ cancel() { releases++; } }), { status: 429, headers: { "Retry-After": "600" } }) : Response.json(pushStatus());
  });
  const api = createPushClient({ userId: "fictional-user", sessionId: "fictional-session" });
  const input = { deviceId, expectedGeneration: null, version: "0", subscription: nativeSubscription };
  await assert.rejects(api.register(input), (error) => error instanceof MessagingClientError && error.status === 429 && error.retryAfterMs === 600_000);
  assert.equal(releases, 1); await api.status();
  t.mock.timers.tick(599_999); await assert.rejects(api.register(input), (error) => error instanceof MessagingClientError && error.status === 429); assert.equal(registrations, 1);
  t.mock.timers.tick(1); await api.register(input); assert.equal(registrations, 2);
});

test("a local cleanup failure cannot prevent independent cleanup or the authoritative sign-out path", async (t) => {
  let remainingCleaned = false;
  const removeFailed = registerPushAuthenticationCleanup(() => { throw new Error("Controlled unavailable local storage"); });
  const removeOther = registerPushAuthenticationCleanup(async () => { remainingCleaned = true; });
  t.after(removeFailed); t.after(removeOther);
  await clearPushBeforeAuthenticationChange(); assert.equal(remainingCleaned, true);
});
