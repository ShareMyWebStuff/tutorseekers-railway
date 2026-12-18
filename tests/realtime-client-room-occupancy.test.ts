import assert from "node:assert/strict";
import { test } from "node:test";
import { clientFixture, deferred } from "./realtime-client-helpers";
import type { RoomParticipantsAcknowledgement, RoomVisibilityAcknowledgement } from "../shared/realtime/room-occupancy-events";

const scope = { roomId: "00000000-0000-4000-8000-000000000010", subscriptionId: "00000000-0000-4000-8000-000000000011" };
const input = { ...scope, revision: "1", limit: 50 };
test("occupancy actions reuse the one authenticated socket and reject malformed client-selected actors", async t => {
  const view = clientFixture(t), socket = await view.connect(); let publications = 0, pages = 0;
  Object.assign(socket, { publishRoomVisibility() { publications++; return true; }, async getRoomParticipants() { pages++; return { ok: false, code: "STALE" } as const; } });
  assert.equal(view.controller.publishRoomVisibility!({ ...scope, visible: true }), true);
  assert.equal(view.controller.publishRoomVisibility!({ ...scope, visible: false }), true);
  assert.deepEqual(await view.controller.getRoomParticipants!(input), { ok: false, code: "STALE" });
  assert.equal(await view.controller.getRoomParticipants!({ ...input, limit: 51 }), null);
  assert.equal(view.controller.publishRoomVisibility!({ ...scope, visible: true, userId: "spoof" } as typeof scope & { visible: boolean }), false);
  assert.equal(publications, 2); assert.equal(pages, 1); assert.equal(view.sockets.length, 1);
});
test("a held participant acknowledgement cannot survive an authenticated account switch", async t => {
  const view = clientFixture(t), socket = await view.connect(), held = deferred<RoomParticipantsAcknowledgement>();
  Object.assign(socket, { getRoomParticipants: () => held.promise });
  const pending = view.controller.getRoomParticipants!(input);
  view.authenticate({ userId: "another-member", sessionId: "another-session" });
  held.resolve({ ok: true, ...scope, revision: "1", onlineCount: 0, participants: [], nextCursor: null, validUntil: view.clock.now() + 45_000 });
  assert.equal(await pending, null);
  assert.equal(view.controller.publishRoomVisibility!({ ...scope, visible: true }), false);
});

test("R14 acknowledged visibility uses the existing socket and rejects actor selection before emission", async t => {
  const view = clientFixture(t), socket = await view.connect(); let calls = 0;
  Object.assign(socket, { async syncRoomVisibility(value: { visible: boolean }) { calls++; return { ok: true, ...scope, visible: value.visible } as const; } });
  assert.deepEqual(await view.controller.syncRoomVisibility!({ ...scope, visible: true }), { ok: true, ...scope, visible: true });
  assert.equal(await view.controller.syncRoomVisibility!({ ...scope, visible: true, userId: "forged" } as typeof scope & { visible: boolean }), null);
  assert.equal(calls, 1); assert.equal(view.sockets.length, 1);
});

for (const change of ["account", "expired session", "socket generation", "sign-out"] as const) {
  test(`R14 a held visibility acknowledgement cannot survive ${change}`, async t => {
    const view = clientFixture(t), socket = await view.connect(), held = deferred<RoomVisibilityAcknowledgement>();
    Object.assign(socket, { syncRoomVisibility: () => held.promise });
    const pending = view.controller.syncRoomVisibility!({ ...scope, visible: true });
    if (change === "account") view.authenticate({ userId: "other", sessionId: "other-session" });
    else if (change === "expired session") { view.authenticate({ userId: "member-a", sessionId: "session-a", expiresAt: view.clock.now() + 10 }); await view.clock.advance(11); }
    else if (change === "socket generation") socket.serverDisconnect();
    else view.controller.setAuthentication({ status: "unauthenticated" });
    held.resolve({ ok: true, ...scope, visible: true }); assert.equal(await pending, null);
  });
}
