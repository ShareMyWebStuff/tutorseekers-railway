import assert from "node:assert/strict";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { Server } from "socket.io";
import { createRealtimeSocket } from "../src/lib/realtime/client";
import type { ClientToServerEvents, ServerToClientEvents } from "../shared/realtime";
import type { RoomVisibilityAcknowledgement } from "../shared/realtime/room-occupancy-events";

test("R14 the real shared socket bounds a lost visibility ACK and validates subsequent responses on the same transport", { timeout: 15_000 }, async t => {
  const http = createServer(), io = new Server<ClientToServerEvents, ServerToClientEvents>(http); let connections = 0, calls = 0;
  io.on("connection", socket => {
    connections++;
    socket.on("chat:room:occupancy-visibility", (input, reply) => {
      calls++; if (!reply || calls === 1) return;
      if (calls === 2) reply({ ok: true, ...input, userId: "forged" } as unknown as RoomVisibilityAcknowledgement);
      else if (calls === 3) reply({ ok: true, ...input, visible: !input.visible });
      else reply({ ok: true, ...input });
    });
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address(); assert(address && typeof address !== "string");
  const port = createRealtimeSocket<ServerToClientEvents>(`http://127.0.0.1:${address.port}`);
  t.after(async () => { port.close(); await new Promise<void>(resolve => io.close(() => resolve())); });
  const connected = new Promise<void>(resolve => port.onConnect(resolve)); port.connect("isolated-wire-test-ticket"); await connected;
  const input = { roomId: "11111111-1111-4111-8111-111111111111", subscriptionId: "22222222-2222-4222-8222-222222222222", visible: true };
  const started = performance.now(); assert.equal(await port.syncRoomVisibility!(input), null);
  assert(performance.now() - started >= 4_500); t.diagnostic(`Lost visibility ACK completed in ${Math.round(performance.now() - started)}ms.`);
  assert.equal(await port.syncRoomVisibility!(input), null); assert.equal(await port.syncRoomVisibility!(input), null);
  assert.deepEqual(await port.syncRoomVisibility!(input), { ok: true, ...input });
  assert.equal(connections, 1); assert.equal(calls, 4);
});
