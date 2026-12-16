import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Manager, type Socket } from "socket.io-client";
import { createRealtimeSocket } from "../src/lib/realtime/client";
import { createPresenceActivity } from "../src/lib/presence/client/activity";

type Packet = { data?: unknown[] };

function adapter(t: TestContext) {
  // Capture the actual nonconnecting Socket created by the production port.
  // Its real emit implementation decides whether to discard a volatile packet.
  const previous = Manager.prototype.socket;
  let captured: Socket | undefined;
  Manager.prototype.socket = function (...args) {
    const socket = Reflect.apply(previous, this, args);
    captured = socket;
    return socket;
  };
  let port: ReturnType<typeof createRealtimeSocket>;
  try { port = createRealtimeSocket("http://127.0.0.1:1"); }
  finally { Manager.prototype.socket = previous; }
  assert(captured);
  assert.equal(port.connected, false);
  const socket = captured as unknown as { connected: boolean; packet(packet: Packet): void; sendBuffer: Packet[] };
  const transport = { writable: false };
  Object.assign(captured.io, { engine: { transport, _hasPingExpired: () => false, close() {} } });
  const packets: unknown[][] = [];
  socket.packet = (packet) => { if (packet.data) packets.push(packet.data); };
  t.after(() => { socket.connected = false; port.close(); });
  let now = 0;
  const activity = createPresenceActivity({
    activity: () => port.publishPresence!({ event: "presence:activity", payload: { version: 1 } }),
    visibility: (visible) => port.publishPresence!({ event: "presence:visibility", payload: { version: 1, visible } }),
  }, () => now);
  t.after(() => activity.dispose());
  return { port, socket, transport, packets, activity, advance(milliseconds: number) { now += milliseconds; } };
}

test("connected visibility survives transport backpressure while ordinary activity remains volatile", (t) => {
  const value = adapter(t);
  value.socket.connected = true;
  value.activity.configure({ enabled: true, visible: true });
  value.activity.input();
  assert.deepEqual(value.packets, [["presence:visibility", { version: 1, visible: true }]]);
  assert.equal(value.socket.sendBuffer.length, 0);

  value.transport.writable = true;
  value.activity.configure({ enabled: true, visible: true });
  value.activity.input();
  assert.equal(value.packets.length, 1, "Transport readiness must not replay a dropped ordinary activity signal or duplicate visibility.");
  value.advance(60_000);
  value.activity.input();
  assert.deepEqual(value.packets[1], ["presence:activity", { version: 1 }]);

  value.transport.writable = false;
  value.activity.configure({ enabled: true, visible: false });
  assert.deepEqual(value.packets[2], ["presence:visibility", { version: 1, visible: false }]);
});

test("disconnected visibility is never buffered and the current connected scope reports its current state once", (t) => {
  const value = adapter(t);
  assert.equal(value.port.publishPresence!({ event: "presence:visibility", payload: { version: 1, visible: true } }), false);
  value.activity.configure({ enabled: true, visible: true });
  value.activity.input();
  assert.deepEqual(value.packets, []);
  assert.equal(value.socket.sendBuffer.length, 0);

  value.socket.connected = true;
  value.activity.configure({ enabled: true, visible: true });
  value.activity.configure({ enabled: true, visible: true });
  assert.deepEqual(value.packets, [["presence:visibility", { version: 1, visible: true }]]);

  value.socket.connected = false;
  value.activity.configure({ enabled: false, visible: true });
  value.activity.configure({ enabled: true, visible: false });
  assert.equal(value.socket.sendBuffer.length, 0);
  assert.equal(value.packets.length, 1);
  value.socket.connected = true;
  value.activity.configure({ enabled: true, visible: false });
  assert.deepEqual(value.packets[1], ["presence:visibility", { version: 1, visible: false }]);
});
