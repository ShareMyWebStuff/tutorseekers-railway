import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { webcrypto } from "node:crypto";
import test from "node:test";
import { JSDOM } from "jsdom";
import { collectBrowserMessageSnapshot, guardBrowserWebSocket, waitForBrowserMessageSnapshot, type BrowserMessageRow } from "../benchmarks/performance/browser.js";
import { historyWindowLimit } from "../src/lib/messaging/client/live-state.js";

function domFixture() {
  const dom = new JSDOM('<ol aria-label="Conversation messages"></ol>', { url: "http://127.0.0.1:3100/messages", runScripts: "outside-only" });
  const list = dom.window.document.querySelector("ol")!;
  list.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 100, 100);
  const read = dom.window.eval(`(${collectBrowserMessageSnapshot.toString()})`) as typeof collectBrowserMessageSnapshot;
  const fill = (rows: readonly BrowserMessageRow[]) => list.replaceChildren(...rows.map(row => { const item = dom.window.document.createElement("li"); item.dataset.messageId = row.id; item.dataset.messageSequence = row.sequence; return item; }));
  return { dom, list, read, fill };
}

test("message readiness owns the copied nonempty snapshot even when an access fence immediately clears DOM", () => {
  const f = domFixture();
  try {
    assert.equal(f.read({}), false);
    f.fill([{ id: "older", sequence: "1" }, { id: "latest", sequence: "2" }]);
    const snapshot = f.read({}); assert(snapshot);
    f.fill([]); assert.equal(f.read({}), false);
    assert.equal(snapshot.length, 2); assert.equal(snapshot[1].sequence, "2");
    assert.equal(new Set(snapshot.map(row => row.id)).size, snapshot.length);
  } finally { f.dom.window.close(); }
});

test("readiness waits for real pagination/live presence but does not hide oversized, duplicate or unordered snapshots", () => {
  const f = domFixture();
  try {
    f.fill([{ id: "old", sequence: "5" }]); assert.equal(f.read({ previousFirstId: "old" }), false); assert.equal(f.read({ requiredId: "new" }), false);
    f.fill([]); assert.equal(f.read({ previousFirstId: "old" }), false, "A temporarily removed first row is not pagination progress.");
    f.fill([{ id: "new", sequence: "7" }, { id: "new", sequence: "6" }]);
    const bad = f.read({ previousFirstId: "old", requiredId: "new" }); assert(bad);
    assert.equal(bad.length, 2); assert.equal(new Set(bad.map(row => row.id)).size, 1); assert(BigInt(bad[1].sequence) < BigInt(bad[0].sequence));
    f.fill(Array.from({ length: historyWindowLimit + 1 }, (_, index) => ({ id: String(index), sequence: String(index + 1) })));
    const oversized = f.read({}); assert(oversized); assert.equal(oversized.length, 301, "The existing audit must see and reject the oversized snapshot.");
    f.list.style.visibility = "hidden"; assert.equal(f.read({}), false);
  } finally { f.dom.window.close(); }
});

test("snapshot wait retains the existing deadline and disposes its handle without a second DOM read", async () => {
  const f = domFixture(); let disposed = 0;
  try {
    f.fill([{ id: "message", sequence: "1" }]);
    const page = { async waitForFunction(_callback: unknown, options: Parameters<typeof collectBrowserMessageSnapshot>[0], timing: { timeout: number }) {
      assert.equal(timing.timeout, 20000); assert.equal(options.requiredId, "message");
      const snapshot = f.read(options); assert(snapshot); f.fill([]);
      return { async jsonValue() { return snapshot; }, async dispose() { disposed++; } };
    } } as unknown as Parameters<typeof waitForBrowserMessageSnapshot>[0];
    const rows = await waitForBrowserMessageSnapshot(page, 20000, { requiredId: "message" }); assert.equal(rows.length, 1); assert.equal(disposed, 1);
    await assert.rejects(waitForBrowserMessageSnapshot(page, 30001), /existing-readiness-deadline/);
    await assert.rejects(waitForBrowserMessageSnapshot(page, 0), /existing-readiness-deadline/);
  } finally { f.dom.window.close(); }
});

function routeFixture(url: string) {
  const calls = { connected: 0, closed: 0, denied: 0 };
  const route = { url: () => url, connectToServer() { calls.connected++; return route; }, async close(options?: { code?: number; reason?: string }) { assert.equal(options?.code, 1008); calls.closed++; } };
  return { route: route as Parameters<typeof guardBrowserWebSocket>[0], calls, denied: () => { calls.denied++; } };
}

test("WebSocket guard connects only exact owned realtime origins before any network creation", async () => {
  for (const url of ["ws://127.0.0.1:3101/socket.io/?EIO=4&transport=websocket", "wss://rt.example.test/socket.io/"]) {
    const f = routeFixture(url); assert.equal(await guardBrowserWebSocket(f.route, ["http://127.0.0.1:3101", "https://rt.example.test"], f.denied), true);
    assert.deepEqual(f.calls, { connected: 1, closed: 0, denied: 0 }); assert.equal(f.route.url(), url);
  }
  for (const url of ["ws://127.0.0.1:31010/", "ws://127.0.0.1:3100/", "ws://rt.example.test.evil/", "ws://private:credential@127.0.0.1:3101/", "http://127.0.0.1:3101/", "ws://127.0.0.1:3101/#fragment", "malformed-private-target"]) {
    const f = routeFixture(url); assert.equal(await guardBrowserWebSocket(f.route, ["http://127.0.0.1:3101", "https://rt.example.test"], f.denied), false);
    assert.deepEqual(f.calls, { connected: 0, closed: 1, denied: 1 });
  }
});

test("installed Playwright routing connects with the originating frame's native WebSocket and unchanged URL/protocols", async () => {
  const bundle = readFileSync(resolve("node_modules/playwright-core/lib/coreBundle.js"), "utf8"), marker = bundle.indexOf("// packages/injected/src/webSocketMock.ts");
  const assignment = bundle.lastIndexOf("source13 = `", marker), start = bundle.indexOf("`", assignment), end = bundle.indexOf("\n`;", marker) + 1;
  assert(assignment >= 0 && marker > assignment && end > marker, "Installed SDK WebSocket injection layout changed; review native handshake compatibility.");
  const source = runInNewContext(bundle.slice(start, end + 1), {}, { timeout: 1000 }) as string;
  const dom = new JSDOM("", { url: "http://127.0.0.1:3100/messages" });
  const created: { url: string; protocols: unknown; frameOrigin: string }[] = [], requests: { id: string; type: string }[] = [];
  class NativeSocket { binaryType = "blob"; readyState = 0; constructor(url: string, protocols: unknown) { created.push({ url, protocols, frameOrigin: dom.window.location.origin }); } }
  const realm: Record<string, unknown> = { WebSocket: NativeSocket, window: dom.window, crypto: webcrypto, Blob: dom.window.Blob, btoa: dom.window.btoa.bind(dom.window), atob: dom.window.atob.bind(dom.window), __pwWebSocketBinding: (request: { id: string; type: string }) => requests.push(request) };
  const sdkModule = { exports: {} as { inject?: () => (global: Record<string, unknown>) => void } };
  try {
    runInNewContext(source, { module: sdkModule, EventTarget: dom.window.EventTarget, Event: dom.window.Event, MessageEvent: dom.window.MessageEvent, CloseEvent: dom.window.CloseEvent, DOMException: dom.window.DOMException, URL, ArrayBuffer, Uint8Array }, { timeout: 1000 });
    sdkModule.exports.inject!()(realm);
    const Constructor = realm.WebSocket as new (url: string, protocols: string[]) => unknown, dispatch = realm.__pwWebSocketDispatch as (request: object) => void;
    const url = "ws://127.0.0.1:3101/socket.io/?EIO=4&transport=websocket", protocols = ["synthetic-protocol"];
    new Constructor(url, protocols); assert.equal(created.length, 0, "Routing must run before the native constructor.");
    const id = requests[0].id, allowed = routeFixture(url);
    allowed.route.connectToServer = () => { dispatch({ id, type: "connect" }); return allowed.route as ReturnType<typeof allowed.route.connectToServer>; };
    await guardBrowserWebSocket(allowed.route, ["http://127.0.0.1:3101"], allowed.denied);
    assert.equal(created.length, 1); assert.equal(created[0].url, url); assert.deepEqual(created[0].protocols, protocols); assert.equal(created[0].frameOrigin, "http://127.0.0.1:3100");
    new Constructor("ws://external.example.test/", []); const forbiddenId = requests.at(-1)!.id;
    const denied = routeFixture("ws://external.example.test/"); denied.route.close = async () => { dispatch({ id: forbiddenId, type: "closePage", code: 1008, wasClean: true }); };
    await guardBrowserWebSocket(denied.route, ["http://127.0.0.1:3101"], denied.denied);
    assert.equal(created.length, 1, "Denied routing must never construct an external native socket.");
  } finally { dom.window.close(); }
});
