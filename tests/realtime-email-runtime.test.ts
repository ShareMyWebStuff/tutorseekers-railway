import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { io } from "socket.io-client";
import type { RealtimeConfig } from "../realtime/src/config.js";
import type { EmailRuntime } from "../realtime/src/email/runtime.js";
import type { Logger } from "../realtime/src/logger.js";
import { createRealtimeServer } from "../realtime/src/server.js";
import { DEFAULT_EMAIL_POLICY } from "../shared/server/email-config.js";
import { allowedOrigin, connect, disconnected, loadTestRealtimeConfig, TestAuthenticationStore, testTimeout } from "./realtime-helpers.js";
import { createTestNotificationListener } from "./realtime-notification-helpers.js";

const enabledEmail: NonNullable<RealtimeConfig["email"]> = {
  enabled: true, provider: "resend", apiKey: "re_unit_fixture_never_sent", from: "TutorSeekers <capture@example.test>",
  baseUrl: "https://tutorseekers.example.test", addressHashKey: Buffer.alloc(32, 7).toString("base64url"),
  databaseUrl: "postgresql://unused:unused@127.0.0.1:1/not_connected", policy: DEFAULT_EMAIL_POLICY,
};

function deferred() { let resolve!: () => void; const promise = new Promise<void>((finish) => { resolve = finish; }); return { promise, resolve }; }
function emailFixture() {
  const calls = { start: 0, close: 0, force: 0 };
  let ready = false;
  let close: () => Promise<void> = async () => undefined, force: () => void = () => undefined;
  const runtime: EmailRuntime = {
    start() { calls.start++; },
    get diagnostics() { return {
      claimed: 0, accepted: 0, captured: 0, suppressed: 0, cancelled: 0, readCancelled: 0, deferred: 0,
      frequencyDeferred: 0, retried: 0, failed: 0, databaseFailures: 0, maxConcurrent: 0, consolidatedMessages: 0,
      ready, running: false, stopped: calls.close > 0, inFlight: 0, scheduled: calls.start > 0 && calls.close === 0,
      pauseUntil: 0, queueDepth: 0, oldestPendingAgeSeconds: 0,
    }; },
    async close() { calls.close++; ready = false; await close(); },
    forceClose() { calls.force++; ready = false; force(); },
  };
  return { runtime, calls, ready(value: boolean) { ready = value; }, closeWith(operation: () => Promise<void>) { close = operation; }, forceWith(operation: () => void) { force = operation; } };
}
function capturedLogger() {
  const records: { event: string; fields: unknown }[] = [];
  const record = (event: string, fields?: Parameters<Logger["info"]>[1]) => { records.push({ event, fields }); };
  const logger: Logger = { debug: record, info: record, warn: record, error: record };
  return { logger, records };
}
async function fixture(t: TestContext, configuration: RealtimeConfig, factory: NonNullable<Parameters<typeof createRealtimeServer>[2]>["emailRuntimeFactory"], shutdownTimeoutMs = 2_000) {
  const store = new TestAuthenticationStore(), captured = capturedLogger();
  const service = createRealtimeServer({ ...configuration, port: 0 }, captured.logger, { store, notificationListenerFactory: createTestNotificationListener, emailRuntimeFactory: factory, shutdownTimeoutMs });
  t.after(() => service.close().catch(() => undefined));
  const listen = async () => {
    await service.listen(); const address = service.httpServer.address(); assert(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };
  const client = async (url: string) => {
    const connection = io(url, { autoConnect: false, reconnection: false, timeout: 2_000, transports: ["websocket"], extraHeaders: { Origin: allowedOrigin }, auth: { ticket: store.issueTicket() } });
    t.after(() => { connection.disconnect(); connection.removeAllListeners(); connection.io.removeAllListeners(); });
    await connect(connection); return connection;
  };
  return { service, store, ...captured, listen, client };
}
async function normalReady(url: string) {
  const response = await fetch(`${url}/ready`);
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: "ready", service: "tutorseekers-realtime" });
}

test("disabled email does not construct a processor or change authenticated Socket.IO and ordinary readiness", { timeout: testTimeout }, async (t) => {
  let factories = 0;
  const view = await fixture(t, loadTestRealtimeConfig({ EMAIL_NOTIFICATIONS_ENABLED: "false" }), () => { factories++; throw new Error("Disabled email must not construct a provider."); });
  const url = await view.listen(), client = await view.client(url); await normalReady(url);
  const email = await fetch(`${url}/email/ready`); assert.equal(email.status, 503); assert.deepEqual(await email.json(), { status: "disabled", service: "tutorseekers-email" });
  const push = await fetch(`${url}/push/ready`); assert.equal(push.status, 503); assert.deepEqual(await push.json(), { status: "disabled", service: "tutorseekers-push" });
  const health = await fetch(`${url}/health`); assert.equal(health.status, 200); await health.text();
  assert.equal(factories, 0); assert(client.connected); assert.equal(view.service.io.sockets.sockets.size, 1);
});

test("invalid optional email credentials fail closed without disabling ordinary readiness or logging their values", { timeout: testTimeout }, async (t) => {
  let factories = 0;
  const configuration = loadTestRealtimeConfig({ EMAIL_NOTIFICATIONS_ENABLED: "true", EMAIL_PROVIDER: "resend", RESEND_API_KEY: "private-invalid-api-key", EMAIL_FROM: "private@example.test" });
  assert.deepEqual(configuration.email, { enabled: false, reason: "configuration" });
  const view = await fixture(t, configuration, () => { factories++; throw new Error("Invalid email must remain disabled."); });
  const url = await view.listen(); await normalReady(url);
  const response = await fetch(`${url}/email/ready`); assert.equal(response.status, 503); assert.deepEqual(await response.json(), { status: "disabled", service: "tutorseekers-email" });
  assert.equal(factories, 0); assert(view.records.some((entry) => entry.event === "email_configuration_unavailable"));
  assert.doesNotMatch(JSON.stringify(view.records), /private-invalid-api-key|private@example\.test/);
});

test("email runtime construction failure is isolated from successful Socket.IO startup and safe health", { timeout: testTimeout }, async (t) => {
  const view = await fixture(t, { ...loadTestRealtimeConfig(), email: enabledEmail }, () => { throw new Error("private-provider-payload private-address@example.test"); });
  const url = await view.listen(), client = await view.client(url); await normalReady(url);
  assert(client.connected); assert.equal(view.service.email, undefined);
  const response = await fetch(`${url}/email/ready`); assert.equal(response.status, 503); assert.deepEqual(await response.json(), { status: "disabled", service: "tutorseekers-email" });
  assert(view.records.some((entry) => entry.event === "email_configuration_unavailable")); assert.doesNotMatch(JSON.stringify(view.records), /private-provider-payload|private-address/);
});

test("email starts once and its own readiness transitions do not change realtime readiness or active sockets", { timeout: testTimeout }, async (t) => {
  const email = emailFixture(); let factories = 0;
  const view = await fixture(t, { ...loadTestRealtimeConfig(), email: enabledEmail }, (config) => { factories++; assert.equal(config, enabledEmail); return email.runtime; });
  assert.equal(email.calls.start, 0); assert.equal(view.service.httpServer.listening, false);
  const [url] = await Promise.all([view.listen(), view.listen()]), client = await view.client(url);
  assert.equal(factories, 1); assert.equal(email.calls.start, 1); assert.equal(view.service.email, email.runtime);
  for (const ready of [false, true, false]) {
    email.ready(ready); const response = await fetch(`${url}/email/ready`);
    assert.equal(response.status, ready ? 200 : 503); assert.equal(response.headers.get("cache-control"), "no-store"); assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(await response.json(), { status: ready ? "ready" : "unavailable", service: "tutorseekers-email" });
    await normalReady(url); assert(client.connected);
  }
});

test("a held optional email close cannot retain authenticated sockets and repeated shutdown closes its owner once", { timeout: testTimeout }, async (t) => {
  const email = emailFixture(), released = deferred(); email.closeWith(() => released.promise);
  t.after(() => released.resolve());
  const view = await fixture(t, { ...loadTestRealtimeConfig(), email: enabledEmail }, () => email.runtime);
  const url = await view.listen(), client = await view.client(url), closed = disconnected(client);
  const first = view.service.close(), second = view.service.close(); assert.equal(first, second);
  await closed;
  assert.equal(client.connected, false); assert.equal(email.calls.close, 1); assert.equal(email.calls.force, 0); assert.equal(view.store.closeCount, 1);
  released.resolve(); await Promise.all([first, second]); await view.service.close();
  assert.equal(email.calls.close, 1); assert.equal(email.calls.start, 1); assert.equal(view.service.httpServer.listening, false);
});

test("the global shutdown deadline force-closes a stalled email lane and releases its HTTP socket", { timeout: testTimeout }, async (t) => {
  const email = emailFixture(), released = deferred(); email.closeWith(() => released.promise);
  email.forceWith(() => released.resolve());
  const view = await fixture(t, { ...loadTestRealtimeConfig(), email: enabledEmail }, () => email.runtime, 40);
  const url = await view.listen(), client = await view.client(url), closed = disconnected(client);
  const began = performance.now(); await assert.rejects(view.service.close(), /time limit/); await closed;
  assert(performance.now() - began < 2_000); assert.equal(email.calls.close, 1); assert.equal(email.calls.force, 1); assert.equal(view.store.closeCount, 1);
  assert.equal(view.service.httpServer.listening, false); assert.equal(view.service.io.engine.clientsCount, 0);
  await assert.rejects(view.service.listen(), /shutting-down/); assert.equal(email.calls.start, 1);
});
