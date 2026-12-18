import assert from "node:assert/strict";
import { test } from "node:test";
import { clientFixture, deferred } from "./realtime-client-helpers";
import type { RoomParticipantsAcknowledgement } from "../shared/realtime/room-occupancy-events";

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
