import assert from "node:assert/strict";
import { test } from "node:test";
import { admitSocketWrite, discardSocketTransport, privatePacketBytes, slowConsumerLimits } from "../realtime/src/connections/slow-consumer.js";
import { connectClient, protocolBarrier, startConnectionHarness, trustedSocket, waitFor } from "./realtime-connections-helpers.js";
import { getSessionRoom } from "../realtime/src/connections/rooms.js";
import type { Logger } from "../realtime/src/logger.js";

function connection(websocket = true) {
  const calls = { closed: 0, terminated: 0 };
  const state = {
    writeBuffer: [] as { data?: unknown }[],
    transport: { name: websocket ? "websocket" : "polling", socket: { bufferedAmount: 0, terminate() { calls.terminated++; this.bufferedAmount = 0; } }, res: { writableLength: 0 } },
    close(discard: boolean) { assert.equal(discard, true); calls.closed++; this.writeBuffer.length = 0; },
  };
  return { state, calls };
}

test("packet admission includes the next packet and rejects the first packet over the fixed cap", () => {
  const view = connection(); view.state.writeBuffer = Array.from({ length: slowConsumerLimits.packets - 1 }, () => ({}));
  assert.deepEqual(admitSocketWrite(view.state, 64), { allowed: true, reason: "ready" });
  view.state.writeBuffer.push({});
  assert.deepEqual(admitSocketWrite(view.state, 64), { allowed: false, reason: "packets" });
});

test("byte admission includes websocket buffered bytes, pending UTF-8 and binary data, and framing", () => {
  const view = connection(); view.state.writeBuffer = [{ data: "é" }, { data: Uint8Array.of(1, 2, 3, 4) }];
  const existingBytes = 2 + 8 + 4 + 8;
  view.state.transport.socket.bufferedAmount = slowConsumerLimits.bytes - existingBytes - 64;
  assert.equal(admitSocketWrite(view.state, 64).allowed, true);
  view.state.transport.socket.bufferedAmount++;
  assert.deepEqual(admitSocketWrite(view.state, 64), { allowed: false, reason: "bytes" });
});

test("polling accounts for a response already buffered outside the Engine.IO queue", () => {
  const view = connection(false); view.state.transport.res.writableLength = slowConsumerLimits.bytes - 64;
  assert.equal(admitSocketWrite(view.state, 64).allowed, true);
  assert.equal(admitSocketWrite(view.state, 65).allowed, false);
  assert.equal(view.calls.closed, 0, "Admission inspection itself must not mutate socket ownership.");
});

test("unsupported SDK shapes, malformed counters and unreadable buffers fail closed", () => {
  for (const value of [undefined, {}, { writeBuffer: [], transport: { name: "unknown" } }, { writeBuffer: [], transport: { name: "websocket", socket: { bufferedAmount: Infinity } } }, { writeBuffer: [{ data: {} }], transport: { name: "polling" } }]) assert.deepEqual(admitSocketWrite(value, 64), { allowed: false, reason: "unavailable" });
  const view = connection();
  assert.equal(admitSocketWrite(view.state, Infinity).allowed, false);
  assert.equal(admitSocketWrite(view.state, -1).allowed, false);
  assert.throws(() => admitSocketWrite(view.state, 64, { packets: 0, bytes: 100 }));
  const unreadable = { get writeBuffer(): never { throw new Error("private-payload-canary"); } };
  assert.doesNotThrow(() => admitSocketWrite(unreadable, 64));
});

test("an oversized queue is rejected before traversing its packet contents", () => {
  let read = false;
  const view = connection();
  view.state.writeBuffer = Array.from({ length: slowConsumerLimits.packets }, () => ({ get data(): never { read = true; throw new Error("Must not inspect an over-cap queue."); } }));
  assert.equal(admitSocketWrite(view.state, 64).reason, "packets"); assert.equal(read, false);
});

test("a synthetic stalled consumer cannot grow beyond the cap while a draining peer keeps receiving", () => {
  const slow = connection(), fast = connection();
  const payload = { version: 1, conversationId: "fictional-conversation" }, size = privatePacketBytes("conversation:changed", [payload]);
  let slowAccepted = 0, fastAccepted = 0, retired = false;
  for (let index = 0; index < 10_000; index++) {
    if (!retired) {
      if (admitSocketWrite(slow.state, size).allowed) { slow.state.writeBuffer.push({ data: JSON.stringify(payload) }); slowAccepted++; }
      else { retired = true; discardSocketTransport(slow.state); }
    }
    if (admitSocketWrite(fast.state, size).allowed) { fastAccepted++; fast.state.writeBuffer.length = 0; }
  }
  assert.equal(slowAccepted, slowConsumerLimits.packets); assert.equal(fastAccepted, 10_000);
  assert.equal(slow.calls.closed, 1); assert.equal(slow.calls.terminated, 1); assert.equal(slow.state.writeBuffer.length, 0);
  assert.equal(fast.calls.closed, 0); assert.equal(fast.calls.terminated, 0);
});

test("forced websocket teardown is attempted even when an Engine.IO close throws", () => {
  let terminated = 0;
  const view = { close() { throw new Error("private-close-error"); }, transport: { name: "websocket", socket: { terminate() { terminated++; } } } };
  assert.doesNotThrow(() => discardSocketTransport(view)); assert.equal(terminated, 1);
  assert.doesNotThrow(() => discardSocketTransport(undefined));
});

test("prospective private writes use UTF-8 framing estimates and reject unserializable input", () => {
  assert(privatePacketBytes("test:private", ["é"]) > privatePacketBytes("test:private", ["e"]));
  const circular: { self?: unknown } = {}; circular.self = circular;
  assert.equal(privatePacketBytes("test:private", [circular]), Infinity);
});

for (const transport of ["websocket", "polling"] as const) test(`a capped ${transport} recipient retires without suppressing its fast peer or retaining socket resources`, { timeout: 8_000 }, async t => {
  const logs: unknown[] = [];
  const logger: Logger = { debug() {}, info() {}, warn(event, fields) { logs.push({ event, fields }); }, error() {} };
  const { service, client } = await startConnectionHarness(t, { logger });
  const slow = client({ userId: "member", sessionId: "slow-session" }, transport), fast = client({ userId: "member", sessionId: "fast-session" });
  const slowReceived: string[] = [], fastReceived: string[] = [];
  slow.on("test:private", packet => slowReceived.push(packet.value)); fast.on("test:private", packet => fastReceived.push(packet.value));
  await Promise.all([slow, fast].map(connectClient)); await protocolBarrier([slow, fast]);
  await waitFor(() => service.typing.getDiagnostics().sources === 2 && service.presence.getDiagnostics().sources === 2, "Authenticated source setup did not complete.");
  const serverSocket = trustedSocket(service, slow);
  // The installed Engine.IO declaration marks this ordinary runtime buffer
  // private. Hold only this owned transport to model an actually stalled peer.
  const engine = serverSocket.conn as unknown as { writeBuffer: { type: "message"; data: string }[]; transport: { writable: boolean } };
  engine.transport.writable = false;
  engine.writeBuffer = Array.from({ length: slowConsumerLimits.packets }, () => ({ type: "message", data: "private-buffer-canary" }));
  assert.equal(service.connections.emitToUser("member", "test:private", { value: "fast-only" }), 1);
  await waitFor(() => !slow.connected && service.io.engine.clientsCount === 1 && engine.writeBuffer.length === 0, "The capped transport or its buffer remained owned.");
  await protocolBarrier([fast]);
  assert.deepEqual(slowReceived, []); assert.deepEqual(fastReceived, ["fast-only"]);
  assert.equal(service.connections.getSessionConnectionCount("slow-session"), 0);
  assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom("slow-session")), false);
  assert.equal(service.typing.getDiagnostics().sources, 1); assert.equal(service.presence.getDiagnostics().sources, 1);
  assert.equal(service.connections.getDeliveryDiagnostics().slowConsumers, 1);
  assert.equal(service.connections.getDeliveryDiagnostics().unavailableBuffers, 0);
  assert.equal(service.connections.emitToSocket(fast.id!, "test:private", { value: "still-fast" }), 1);
  await protocolBarrier([fast]); assert.deepEqual(fastReceived, ["fast-only", "still-fast"]);
  assert(!JSON.stringify(logs).includes("private-buffer-canary")); assert(!JSON.stringify(logs).includes("slow-session"));
});
