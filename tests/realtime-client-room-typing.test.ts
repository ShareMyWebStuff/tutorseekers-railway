import assert from "node:assert/strict";
import { test } from "node:test";
import { clientFixture } from "./realtime-client-helpers";

const input = { version: 1 as const, roomId: "00000000-0000-4000-8000-000000000010", subscriptionId: "00000000-0000-4000-8000-000000000011" };

test("room typing start/stop reuse the one authenticated socket and reject spoofed or oversized inputs", async t => {
  const f = clientFixture(t), socket = await f.connect(), values: unknown[] = [];
  Object.assign(socket, { publishRoomTyping(value: unknown, active: boolean) { values.push({ value, active }); return true; } });
  assert.equal(f.controller.publishRoomTyping!(input, true), true);
  assert.equal(f.controller.publishRoomTyping!(input, false), true);
  for (const value of [{ ...input, userId: "forged" }, { ...input, displayName: "Injected" }, { ...input, consent: true }, { ...input, body: "Never send draft contents" }, { ...input, roomId: "x".repeat(10_000) }]) assert.equal(f.controller.publishRoomTyping!(value, true), false);
  assert.equal(f.controller.publishRoomTyping!(input, 1 as unknown as boolean), false);
  assert.deepEqual(values, [{ value: input, active: true }, { value: input, active: false }]);
  assert.equal(f.sockets.length, 1);
});

for (const reason of ["disconnect", "sign-out", "expired session", "account switch"] as const) {
  test(`room typing publication is fenced after ${reason}`, async t => {
    const f = clientFixture(t), socket = await f.connect(); let calls = 0;
    Object.assign(socket, { publishRoomTyping() { calls++; return true; } });
    assert.equal(f.controller.publishRoomTyping!(input, true), true);
    if (reason === "disconnect") socket.serverDisconnect();
    if (reason === "sign-out") f.controller.suspendForSignOut();
    if (reason === "expired session") { f.authenticate({ userId: "member-a", sessionId: "session-a", expiresAt: f.clock.now() + 10 }); await f.clock.advance(11); }
    if (reason === "account switch") f.authenticate({ userId: "replacement", sessionId: "replacement-session" });
    assert.equal(f.controller.publishRoomTyping!(input, true), false);
    assert.equal(f.controller.publishRoomTyping!(input, false), false); assert.equal(calls, 1);
  });
}

test("optional typing socket capability failures are contained without disrupting the shared connection", async t => {
  const f = clientFixture(t), socket = await f.connect();
  assert.equal(f.controller.publishRoomTyping!(input, true), false);
  Object.assign(socket, { publishRoomTyping() { throw new Error("Optional activity unavailable"); } });
  assert.equal(f.controller.publishRoomTyping!(input, true), false);
  assert.equal(f.controller.getSnapshot().isConnected, true); assert.equal(f.sockets.length, 1);
});
