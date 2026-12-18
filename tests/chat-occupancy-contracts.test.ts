import assert from "node:assert/strict";
import { test } from "node:test";
import { roomPresenceDisplayName } from "../shared/room-occupancy";
import { isRoomOccupancySummary, isRoomOccupancyUnavailableEvent, isRoomOccupancyVisibility, isRoomVisibilityAcknowledgement, isRoomParticipant, isRoomParticipantsInput, isRoomParticipantsAcknowledgement } from "../shared/realtime/room-occupancy-events";

const scope = { roomId: "00000000-0000-4000-8000-000000000010", subscriptionId: "00000000-0000-4000-8000-000000000011" };
const summary = { version: 1, ...scope, revision: "3", onlineCount: 2, sharing: false, validUntil: 1_900_000_000_000 };
const participant = { participantId: "a".repeat(43), displayName: "Élodie O'Brien", roomRole: "moderator", isSelf: false };
test("R14 visibility acknowledgements contain only acceptance scope or bounded public retry information", () => {
  for (const visible of [true, false]) assert(isRoomVisibilityAcknowledgement({ ok: true, ...scope, visible }));
  for (const code of ["INVALID_INPUT", "NOT_AVAILABLE", "UNAVAILABLE"]) assert(isRoomVisibilityAcknowledgement({ ok: false, code }));
  assert(isRoomVisibilityAcknowledgement({ ok: false, code: "RATE_LIMITED", retryAfterMs: 2_000 }));
  for (const retryAfterMs of [0, -1, 2_001, 0.5, "2000", Infinity]) assert(!isRoomVisibilityAcknowledgement({ ok: false, code: "RATE_LIMITED", retryAfterMs }));
  for (const value of [{ ok: true, ...scope, visible: 1 }, { ok: true, ...scope, visible: true, userId: "actor" }, { ok: false, code: "RATE_LIMITED" }, { ok: false, code: "NOT_AVAILABLE", retryAfterMs: 1 }]) assert(!isRoomVisibilityAcknowledgement(value));
});
test("occupancy summaries contain only the authorised count, own preference and subscription lease", () => {
  assert(isRoomOccupancySummary(summary)); assert(isRoomOccupancySummary({ ...summary, onlineCount: 0 }));
  for (const extra of ["userId", "sessionId", "socketId", "hiddenCount", "participants", "email", "lastSeen"]) assert(!isRoomOccupancySummary({ ...summary, [extra]: "protected" }));
  for (const onlineCount of [-1, 0.5, 10_001, Number.NaN, "2"]) assert(!isRoomOccupancySummary({ ...summary, onlineCount }));
  for (const revision of ["", "-1", "01", "opaque", "9".repeat(21)]) assert(!isRoomOccupancySummary({ ...summary, revision }));
  assert(!isRoomOccupancySummary({ ...summary, validUntil: Number.POSITIVE_INFINITY }));
  assert(isRoomOccupancyUnavailableEvent({ version: 1, ...scope }));
  assert(!isRoomOccupancyUnavailableEvent({ version: 1, ...scope, onlineCount: 0 }));
});
test("occupancy client actions reject spoofed actors, malformed scope and unbounded pagination", () => {
  assert(isRoomOccupancyVisibility({ ...scope, visible: true }));
  assert(!isRoomOccupancyVisibility({ ...scope, visible: true, userId: "spoofed" }));
  assert(!isRoomOccupancyVisibility({ ...scope, visible: 1 }));
  const input = { ...scope, revision: "3" };
  assert(isRoomParticipantsInput(input)); assert(isRoomParticipantsInput({ ...input, limit: 50, cursor: "a".repeat(43) }));
  for (const limit of [0, 51, 1.5, "50", Number.NaN]) assert(!isRoomParticipantsInput({ ...input, limit }));
  for (const cursor of ["short", "x".repeat(2049), "private token", null]) assert(!isRoomParticipantsInput({ ...input, cursor }));
  assert(!isRoomParticipantsInput({ ...input, after: "internal-account" }));
  assert(!isRoomParticipantsInput({ ...input, roomId: "not-a-room" }));
});
test("participant pages remain bounded safe projections with unique room-scoped identifiers", () => {
  const page = { ok: true, ...scope, revision: "3", onlineCount: 2, participants: [participant], nextCursor: null, validUntil: summary.validUntil };
  assert(isRoomParticipant(participant)); assert(isRoomParticipantsAcknowledgement(page));
  for (const extra of ["userId", "email", "sessionId", "identityId", "membershipGeneration", "lastSeen"]) assert(!isRoomParticipantsAcknowledgement({ ...page, participants: [{ ...participant, [extra]: "private" }] }));
  assert(!isRoomParticipantsAcknowledgement({ ...page, participants: [participant, participant] }));
  assert(!isRoomParticipantsAcknowledgement({ ...page, onlineCount: 0 }));
  assert(!isRoomParticipantsAcknowledgement({ ...page, participants: Array.from({ length: 51 }, (_, index) => ({ ...participant, participantId: String(index).padEnd(43, "x") })), onlineCount: 51 }));
  for (const code of ["INVALID_INPUT", "NOT_AVAILABLE", "UNAVAILABLE", "RATE_LIMITED", "STALE"]) assert(isRoomParticipantsAcknowledgement({ ok: false, code }));
  assert(!isRoomParticipantsAcknowledgement({ ok: false, code: "UNAVAILABLE", participants: [] }));
});
test("room consent previews and published labels use the same bounded contact-free chat label", () => {
  assert.equal(roomPresenceDisplayName("  E\u0301lodie   O'Brien  "), "Élodie O'Brien");
  assert.equal(roomPresenceDisplayName("Tutor\u0000 Host"), "Tutor Host");
  assert.equal([...roomPresenceDisplayName("x".repeat(101))].length, 100);
  for (const value of [null, "", "person@example.test", "https://example.test", "+44 (1234) 567890", "123456789"]) assert.equal(roomPresenceDisplayName(value), "Room member");
});
