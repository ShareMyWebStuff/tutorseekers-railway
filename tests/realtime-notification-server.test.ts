import assert from "node:assert/strict";
import { test } from "node:test";
import { io } from "socket.io-client";
import { createRealtimeServer } from "../realtime/src/server.js";
import type { NotificationListenerOptions } from "../realtime/src/notifications/types.js";
import { TestNotificationListener } from "./realtime-notification-helpers.js";
import { allowedOrigin, connect, loadTestRealtimeConfig, TestAuthenticationStore, testTimeout } from "./realtime-helpers.js";
import { waitFor } from "./realtime-connections-helpers.js";

test("listener availability overrides cached readiness immediately and recovery reconciles missed revocation", { timeout: testTimeout }, async (t) => {
  const store = new TestAuthenticationStore();
  let listener: TestNotificationListener | undefined;
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, {
    store,
    notificationListenerFactory(options) { listener = new TestNotificationListener(options); return listener; },
  });
  t.after(() => service.close());
  await service.listen();
  assert(listener);
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const client = io(url, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: allowedOrigin }, auth: { ticket: store.issueTicket() } });
  t.after(() => { client.disconnect(); client.removeAllListeners(); });
  await connect(client);
  let response = await fetch(`${url}/ready`);
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(store.readinessCount, 1);
  listener.setAvailable(false);
  response = await fetch(`${url}/ready`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: "unavailable", service: "tutorseekers-realtime" });
  assert.equal(store.readinessCount, 1, "the listener gate overrides the positive database cache");
  response = await fetch(`${url}/health`);
  assert.equal(response.status, 200);
  await response.text();
  assert(client.connected, "listener outage alone preserves a healthy authenticated transport");
  store.sessions.delete("trusted-session");
  listener.setAvailable(true);
  await waitFor(() => !client.connected, "recovered subscription must reconcile the revoked session");
  response = await fetch(`${url}/ready`);
  assert.equal(response.status, 200);
  await response.text();
});

test("global shutdown deadline force-closes a stalled listener and suppresses late subscription work", { timeout: testTimeout }, async (t) => {
  const store = new TestAuthenticationStore();
  let finish: (() => void) | undefined;
  let forced = false;
  let options: NotificationListenerOptions | undefined;
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, {
    store, shutdownTimeoutMs: 30,
    notificationListenerFactory(configuration) {
      options = configuration;
      const fixture = new TestNotificationListener(configuration);
      fixture.stop = () => new Promise<void>((resolve) => { finish = resolve; });
      fixture.forceStop = () => { forced = true; finish?.(); };
      return fixture;
    },
  });
  t.after(() => service.close().catch(() => undefined));
  await service.listen();
  await assert.rejects(service.close(), /time limit/);
  assert(forced);
  assert.equal(service.httpServer.listening, false);
  const before = service.notifications.dispatcher.getDiagnostics();
  await options?.onSubscribed?.();
  options?.onNotification({ channel: "tutorseekers_realtime", payload: "private rejected payload" });
  assert.deepEqual(service.notifications.dispatcher.getDiagnostics(), before);
});
