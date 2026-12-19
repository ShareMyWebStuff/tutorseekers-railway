import assert from "node:assert/strict";
import test from "node:test";
import { runUnreadReconciliationNative } from "../../benchmarks/chat-room-unread-reconciliation";
import { randomUUID } from "node:crypto";
import { chatActorFor, chatFixture, seedChatMember, waitForChatCondition } from "../chat-test-helpers";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events";

test("oversized UTF-8 membership subjects retain the conservative room fence", { timeout: 30_000 }, async t => {
  const f = await chatFixture(t), owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const core = createChatRoomRepository(f.pool), room = await core.createTutorRoom(await chatActorFor(owner), { name: "Oversized opaque routing subject", status: "active", visibility: "public" });
  const userId = "\u{1F642}".repeat(512), identityId = randomUUID();
  await f.pool.query('INSERT INTO "user" (id,name,email,"emailVerified",role) VALUES ($1,$2,$3,true,\'student\')', [userId, "Fictional UTF-8 account", `${randomUUID()}@example.test`]);
  await f.pool.query('INSERT INTO messaging_identity (id,"userId") VALUES ($1,$2)', [identityId, userId]);
  await f.pool.query('INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,\'adult\',\'unverified\',\'enabled\')', [userId]);
  const listener = await f.pool.connect(), received: string[] = [];
  const receive = (notification: { payload?: string }) => { if (notification.payload) received.push(notification.payload); };
  try {
    listener.on("notification", receive); await listener.query("LISTEN tutorseekers_realtime");
    await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [room.id, identityId]);
    await waitForChatCondition(() => received.some(payload => JSON.parse(payload).roomId === room.id), "An oversized precise subject lost the previous room security fence.");
    const payloads = received.filter(payload => JSON.parse(payload).roomId === room.id);
    assert.equal(payloads.length, 1);
    const parsed = parseDatabaseRealtimeNotification("tutorseekers_realtime", payloads[0]); assert(parsed.ok);
    assert.equal(parsed.event.type, "chat.room.access_changed");
    assert.equal(Buffer.byteLength(payloads[0], "utf8") <= 2_048, true); assert(!payloads[0].includes(userId));
    assert.deepEqual(Object.keys(parsed.event).sort(), ["eventId", "occurredAt", "roomId", "type", "version"]);
  } finally { await listener.query("UNLISTEN *"); listener.off("notification", receive); listener.release(); }
});

test("thirty-second genuine PostgreSQL member changes preserve global and active-room progress across authenticated tabs", { timeout: 120_000 }, async t => {
  const report = await runUnreadReconciliationNative();
  assert.equal(report.starvedEligibleTabs, 0); assert.equal(report.unexpectedOtherMemberHints, 0);
  assert.equal(report.unchangedViewerAccessFrames, 0); assert.equal(report.resources.ownedSchemaAndPoolsCleaned, true);
  t.diagnostic(JSON.stringify(report));
});
