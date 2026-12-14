import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRealtimeClientConfig } from "../src/lib/realtime/config.js";
import { socketErrorCode } from "../src/lib/realtime/errors.js";
import { clientFixture, flushWork } from "./realtime-client-helpers.js";
import type { RealtimeController } from "../src/lib/realtime/connection-controller.js";
import type { BrowserTestEvents } from "./realtime-client-helpers.js";
import { createRealtimeSocket } from "../src/lib/realtime/client.js";

test("public realtime URL configuration defaults only outside production", () => {
  assert.deepEqual(loadRealtimeClientConfig(undefined), { url: "http://localhost:3001", errorCode: null });
  assert.deepEqual(loadRealtimeClientConfig(undefined, "production"), { url: null, errorCode: "CONFIGURATION_INVALID" });
  assert.deepEqual(loadRealtimeClientConfig("https://realtime.example/", "production"), { url: "https://realtime.example", errorCode: null });
  assert.equal(loadRealtimeClientConfig("http://localhost:3001", "production").url, "http://localhost:3001");
  assert.equal(loadRealtimeClientConfig("http://127.0.0.1:3001", "production").url, "http://127.0.0.1:3001");
});

for (const url of ["", "not-a-url", "http://realtime.example", "ftp://realtime.example", "https://user:password@realtime.example", "https://realtime.example/socket.io", "https://realtime.example?ticket=secret", "https://realtime.example#fragment", "http://realtime.railway.internal:3001", "https://*.example", "https:///example.com"]) {
  test(`unsafe public realtime URL configuration is disabled (${url.includes("password") || url.includes("secret") ? "sensitive value omitted" : url})`, () => {
    assert.deepEqual(loadRealtimeClientConfig(url, "production"), { url: null, errorCode: "CONFIGURATION_INVALID" });
  });
}

test("socket errors expose only supported public error classifications", () => {
  for (const code of ["AUTH_REQUIRED", "AUTH_INVALID", "AUTH_UNAVAILABLE", "SESSION_REVOKED"] as const) assert.equal(socketErrorCode({ data: { code } }), code);
  assert.equal(socketErrorCode(new Error("private database response")), "NETWORK_ERROR");
  assert.equal(socketErrorCode({ data: { code: "private-session-id" } }), "NETWORK_ERROR");
});

test("constructing a client port and subscribing do not establish a transport", () => {
  const port = createRealtimeSocket<BrowserTestEvents>("http://127.0.0.1:1");
  const unsubscribe = port.onEvent("test:notice", () => undefined);
  assert.equal(port.connected, false);
  unsubscribe(); port.close();
});

test("typed subscribers are independent, do not connect, and survive legitimate reconnection once", async (t) => {
  const fixture = clientFixture(t);
  const first = await fixture.connect();
  const seen: string[] = [];
  const listener = (payload: { value: string }) => seen.push(payload.value);
  const stopOne = fixture.controller.subscribeEvent("test:notice", listener);
  const stopTwo = fixture.controller.subscribeEvent("test:notice", listener);
  assert.equal(fixture.requests.length, 1);
  first.notice("first");
  assert.deepEqual(seen, ["first", "first"]);
  stopOne(); first.notice("second");
  assert.deepEqual(seen, ["first", "first", "second"]);
  first.serverDisconnect(); await flushWork(); await fixture.clock.advance(500);
  assert.equal(fixture.sockets.length, 2);
  fixture.sockets[1].succeed(); fixture.sockets[1].notice("third"); first.notice("obsolete");
  assert.deepEqual(seen, ["first", "first", "second", "third"]);
  stopTwo(); fixture.sockets[1].notice("removed");
  assert.deepEqual(seen, ["first", "first", "second", "third"]);
});

test("connection snapshots reveal no ticket, raw socket, session identity or exception details", async (t) => {
  const fixture = clientFixture(t);
  await fixture.connect();
  const serialized = JSON.stringify(fixture.controller.getSnapshot());
  assert.doesNotMatch(serialized, /member-a|session-a|handshake|socket|cookie/i);
  assert.equal(serialized.includes(fixture.requests[0].ticket!), false);
});

function typedEventContractRegression(controller: RealtimeController<BrowserTestEvents>, productionHook: typeof import("../src/hooks/use-realtime-event.js").useRealtimeEvent, productionController: RealtimeController) {
  // @ts-expect-error production event names cannot be replaced by arbitrary strings
  controller.subscribeEvent("unknown:event", () => undefined);
  // @ts-expect-error listener payloads follow the shared event map
  controller.subscribeEvent("test:notice", (payload: { wrong: number }) => payload.wrong);
  // @ts-expect-error the empty production contract exposes no invented application events
  productionHook("invented:event", () => undefined);
  // @ts-expect-error the controller shares the empty production event contract
  productionController.subscribeEvent("invented:event", () => undefined);
  // @ts-expect-error transport lifecycle events belong to the controller
  controller.subscribeEvent("connect", () => undefined);
}
void typedEventContractRegression;
