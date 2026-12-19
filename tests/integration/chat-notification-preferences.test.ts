import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomGroupNotificationStore } from "../../realtime/src/notifications/room-group-store.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import { isGroupNotificationPreferences, isRoomNotificationPreference } from "../../shared/chat-room-notification-preferences.js";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository.js";
import { createRoomNotificationPreferenceRepository } from "../../src/lib/chat-rooms/notification-repository.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { createRoomUnreadRepository } from "../../src/lib/chat-rooms/unread-repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, ownChatMembership, rejectedChatTransaction, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

const secret = "notification-preferences-isolated-integration-secret";
const denied = (code?: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && (!code || error.code === code);

test("persistent group notification choices and set-based current message eligibility", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool);
  const preferences = createRoomNotificationPreferenceRepository(f.pool, { secret }), history = createRoomMessageRepository(f.pool, { secret });
  const unread = createRoomUnreadRepository(f.pool, { secret }), privateMessages = createMessagingRepository(f.pool), store = createRoomGroupNotificationStore(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const viewer = await seedChatMember(f.pool), peer = await seedChatMember(f.pool), outsider = await seedChatMember(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const o = await chatActorFor(owner), v = await chatActorFor(viewer), p = await chatActorFor(peer), a = await chatActorFor(admin), x = await chatActorFor(outsider);
  let ordinal = 0;
  const make = async () => {
    const room = await core.createTutorRoom(o, { name: `Fictional notification room ${++ordinal}`, visibility: "public", status: "active" });
    const membership = await core.joinRoom(v, { roomId: room.id }); await core.joinRoom(p, { roomId: room.id });
    const current = await preferences.getRoom(v, { roomId: room.id });
    return { room, membership, current, roomId: room.id };
  };
  const post = async (roomId: string, actor = o) => {
    const membership = ownChatMembership(await core.getMembership(actor, { roomId }));
    return (await core.persistMessage(actor, { roomId, expectedGeneration: membership.membershipGeneration, body: "Fictional content never included in notification" })).message;
  };
  const targets = (messageId: string, users = [viewer.userId], sessions?: string[]) => store.recipients([messageId], users, sessions);
  const global = async (patch: Partial<{ enabled: boolean; sound: boolean; content: "generic" | "room_name" }> = {}) => {
    const current = await preferences.getGlobal(v);
    return preferences.updateGlobal(v, { enabled: current.enabled, sound: current.sound, content: current.content, revision: current.revision, ...patch });
  };
  const changeRoom = async (roomId: string, mode: "inherit" | "enabled" | "muted", muteFor?: 3_600 | 28_800 | 86_400 | 604_800) => {
    const current = await preferences.getRoom(v, { roomId });
    return preferences.updateRoom(v, { roomId, context: current.context, preferences: { revision: current.revision, mode, ...(muteFor === undefined ? {} : { muteFor }) } });
  };

  await t.test("absent preferences are lazy, enabled, generic and silent", async () => {
    const before = await f.pool.query('SELECT (SELECT count(*)::int FROM account_group_notification_preference) AS accounts,(SELECT count(*)::int FROM chat_room_notification_preference) AS rooms');
    assert.deepEqual(before.rows, [{ accounts: 0, rooms: 0 }]);
    const current = await preferences.getGlobal(v); assert(isGroupNotificationPreferences(current));
    assert.deepEqual({ ...current, serverNow: "clock" }, { enabled: true, sound: false, content: "generic", revision: "0", serverNow: "clock" });
    const s = await make(); assert(isRoomNotificationPreference(s.current)); assert.equal(s.current.mode, "inherit"); assert(!s.current.muted);
    const rows = await targets((await post(s.roomId)).id); assert.equal(rows.length, 1); assert.equal(rows[0].payload.roomName, null); assert(!rows[0].payload.sound);
    const after = await f.pool.query('SELECT (SELECT count(*)::int FROM account_group_notification_preference) AS accounts,(SELECT count(*)::int FROM chat_room_notification_preference) AS rooms');
    assert.deepEqual(after.rows, before.rows);
  });
  await t.test("explicit global opt-out dominates room enabled without changing unread or history", async () => {
    const s = await make(); await changeRoom(s.roomId, "enabled");
    const disabled = await global({ enabled: false }); assert(!disabled.enabled); assert.equal(disabled.revision, "1");
    const message = await post(s.roomId); assert.deepEqual(await targets(message.id), []);
    const shell = await history.openShell(v, { roomId: s.roomId });
    assert.equal((await unread.get(v, { roomId: s.roomId, context: shell.context })).count, "1");
    assert.equal((await history.open(v, { roomId: s.roomId })).page.items[0].id, message.id);
    assert.equal(ownChatMembership(await core.getMembership(v, { roomId: s.roomId })).lastReadSequence, "0");
    await global({ enabled: true });
  });
  await t.test("room-name presentation and sounds are explicit account-only choices", async () => {
    const s = await make(); await global({ content: "room_name", sound: true });
    const rows = await targets((await post(s.roomId)).id); assert.equal(rows[0].payload.roomName, s.room.name); assert(rows[0].payload.sound);
    const text = JSON.stringify(rows); assert(!text.includes("Fictional content never")); assert(!text.includes("senderIdentityId"));
    const other = await preferences.getGlobal(p); assert(!other.sound); assert.equal(other.content, "generic");
    await global({ content: "generic", sound: false });
  });
  for (const duration of [3_600, 28_800, 86_400, 604_800] as const) await t.test(`${duration}-second mute uses authoritative UTC time and expiry`, async () => {
    const s = await make(), muted = await changeRoom(s.roomId, "muted", duration);
    assert(muted.muted && muted.muteUntil); const delta = Date.parse(muted.muteUntil) - Date.parse(muted.serverNow);
    assert(delta > duration * 1_000 - 2_000 && delta <= duration * 1_000, "Expiry is derived from the database clock, not a browser timestamp.");
    const message = await post(s.roomId); assert.deepEqual(await targets(message.id), []);
    await f.pool.query('UPDATE chat_room_notification_preference SET "muteUntil"=clock_timestamp()-interval \'1 second\' WHERE "roomId"=$1 AND "identityId"=$2', [s.roomId, viewer.identityId]);
    const expired = await preferences.getRoom(v, { roomId: s.roomId }); assert(!expired.muted); assert.equal(expired.mode, "muted");
    assert.equal((await targets((await post(s.roomId)).id)).length, 1);
  });
  await t.test("permanent mute persists through service instances and explicit unmute restores future eligibility", async () => {
    const s = await make(), muted = await changeRoom(s.roomId, "muted"); assert(muted.muted); assert.equal(muted.muteUntil, null);
    const restored = await createRoomNotificationPreferenceRepository(f.pool, { secret }).getRoom(v, { roomId: s.roomId });
    assert(restored.muted); assert.equal(restored.revision, muted.revision); assert.deepEqual(await targets((await post(s.roomId)).id), []);
    const unmuted = await changeRoom(s.roomId, "inherit"); assert(!unmuted.muted); assert.equal(unmuted.muteUntil, null);
    assert.equal((await targets((await post(s.roomId)).id)).length, 1);
  });
  await t.test("reenabling global notifications cannot replay an event committed during opt-out", async () => {
    const s = await make(); await global({ enabled: false });
    const duringOptOut = await post(s.roomId);
    await global({ enabled: true });
    assert.deepEqual(await targets(duringOptOut.id), [], "A delayed message batch must retain the new global preference baseline.");
    assert.equal((await targets((await post(s.roomId)).id)).length, 1);
  });
  await t.test("unmuting a room cannot replay an event committed during its saved mute", async () => {
    const s = await make(); await changeRoom(s.roomId, "muted");
    const duringMute = await post(s.roomId);
    await changeRoom(s.roomId, "inherit");
    assert.deepEqual(await targets(duringMute.id), [], "A delayed message batch must retain the room preference baseline.");
    assert.equal((await targets((await post(s.roomId)).id)).length, 1);
  });
  await t.test("automatic temporary mute expiry cannot replay an event created before its expiry boundary", async () => {
    const s = await make();
    // A fixture-only short expiry exercises real authoritative timestamp
    // comparison. Public requests still accept only the four fixed durations.
    await f.pool.query(`INSERT INTO chat_room_notification_preference ("roomId","identityId","admissionAt",mode,"muteUntil")
      SELECT "roomId","identityId","joinedAt",'muted',clock_timestamp()+interval '200 milliseconds'
      FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2`, [s.roomId, viewer.identityId]);
    const duringMute = await post(s.roomId);
    await waitForChatCondition(async () => (await f.pool.query<{ expired: boolean }>('SELECT "muteUntil"<=clock_timestamp() AS expired FROM chat_room_notification_preference WHERE "roomId"=$1 AND "identityId"=$2', [s.roomId, viewer.identityId])).rows[0].expired, "The saved temporary mute reached its real database expiry.");
    assert.deepEqual(await targets(duringMute.id), [], "Expiration restores future eligibility and cannot alert on muted history.");
    assert.equal((await targets((await post(s.roomId)).id)).length, 1);
  });
  await t.test("preferences persist across new authenticated sessions and devices", async () => {
    const s = await make(); await changeRoom(s.roomId, "muted"); await global({ sound: true });
    const sessionId = randomUUID(); await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [sessionId, randomUUID(), viewer.userId]);
    const device = await chatActorFor({ userId: viewer.userId, sessionId });
    assert((await preferences.getGlobal(device)).sound); assert((await preferences.getRoom(device, { roomId: s.roomId })).muted);
    await assert.rejects(preferences.updateRoom(device, { roomId: s.roomId, context: s.current.context, preferences: { revision: "0", mode: "enabled" } }), denied("CONFLICT"));
    await f.pool.query('DELETE FROM session WHERE id=$1', [sessionId]); await global({ sound: false });
  });
  await t.test("concurrent first saves use CAS and an exact idempotent retry cannot overwrite a later choice", async () => {
    const fresh = await seedChatMember(f.pool), actor = await chatActorFor(fresh);
    const outcomes = await Promise.allSettled([
      preferences.updateGlobal(actor, { revision: "0", enabled: false, sound: false, content: "generic" }),
      preferences.updateGlobal(actor, { revision: "0", enabled: true, sound: true, content: "room_name" }),
    ]);
    assert.equal(outcomes.filter(row => row.status === "fulfilled").length, 1);
    const current = await preferences.getGlobal(actor);
    const repeated = await preferences.updateGlobal(actor, { revision: "0", enabled: current.enabled, sound: current.sound, content: current.content });
    assert.equal(repeated.revision, current.revision);
    await assert.rejects(preferences.updateGlobal(actor, { revision: "0", enabled: !current.enabled, sound: false, content: "generic" }), denied("CONFLICT"));
  });
  await t.test("concurrent room writes and duplicated temporary mute cannot extend saved expiry", async () => {
    const s = await make(), input = { roomId: s.roomId, context: s.current.context, preferences: { revision: "0", mode: "muted" as const, muteFor: 3_600 as const } };
    const outcomes = await Promise.allSettled([preferences.updateRoom(v, input), preferences.updateRoom(v, input)]);
    assert.equal(outcomes.filter(row => row.status === "fulfilled").length, 1);
    const current = await preferences.getRoom(v, { roomId: s.roomId }); assert(current.muted);
    await assert.rejects(preferences.updateRoom(v, input), denied("CONFLICT"));
    assert.equal((await preferences.getRoom(v, { roomId: s.roomId })).muteUntil, current.muteUntil);
  });
  await t.test("new admission restores defaults and old context cannot mutate replacement membership", async () => {
    const s = await make(), muted = await changeRoom(s.roomId, "muted");
    await core.leaveRoom(v, { roomId: s.roomId, expectedGeneration: s.membership.membershipGeneration, expectedVersion: s.membership.version });
    const left = ownChatMembership(await core.getMembership(v, { roomId: s.roomId }));
    await core.joinRoom(v, { roomId: s.roomId, expectedGeneration: left.membershipGeneration });
    const replacement = await preferences.getRoom(v, { roomId: s.roomId }); assert.equal(replacement.mode, "inherit"); assert.equal(replacement.revision, "0");
    await assert.rejects(preferences.updateRoom(v, { roomId: s.roomId, context: muted.context, preferences: { revision: "0", mode: "muted" } }), denied("CONFLICT"));
    assert.equal((await targets((await post(s.roomId)).id)).length, 1);
  });
  await t.test("continuous role changes preserve preferences but retire stale mutation generations", async () => {
    const s = await make(), muted = await changeRoom(s.roomId, "muted");
    await core.changeMembership(o, { roomId: s.roomId, userId: viewer.userId, expectedGeneration: s.membership.membershipGeneration, expectedVersion: s.membership.version, membershipRole: "moderator" });
    const current = await preferences.getRoom(v, { roomId: s.roomId }); assert(current.muted); assert.equal(current.revision, muted.revision);
    await assert.rejects(preferences.updateRoom(v, { roomId: s.roomId, context: muted.context, preferences: { revision: muted.revision, mode: "inherit" } }), denied("CONFLICT"));
  });
  await t.test("batched room preferences omit inaccessible and unknown rooms without enumeration", async () => {
    const s = await make(), unknown = randomUUID();
    assert.deepEqual((await preferences.getRooms(v, [unknown, s.roomId])).map(row => row.roomId), [s.roomId]);
    assert.deepEqual(await preferences.getRooms(x, [s.roomId, unknown]), []);
    await assert.rejects(preferences.getRoom(x, { roomId: s.roomId }), denied());
    await assert.rejects(preferences.getRoom(a, { roomId: s.roomId }), denied());
    await assert.rejects(preferences.getGlobal(a), denied("NOT_AUTHORIZED"));
    assert.throws(() => preferences.getRooms(v, Array.from({ length: 101 }, () => randomUUID())), denied("INVALID_INPUT"));
  });
  await t.test("own messages, strangers and arbitrary connected sessions receive no notification", async () => {
    const s = await make(); const own = await post(s.roomId, v);
    assert.deepEqual(await targets(own.id), []);
    const incoming = await post(s.roomId); assert.deepEqual(await targets(incoming.id, [outsider.userId, admin.userId]), []);
    assert.deepEqual(await targets(incoming.id, [viewer.userId], [peer.sessionId]), []);
    const exact = await targets(incoming.id, [viewer.userId], [viewer.sessionId]); assert.deepEqual(exact[0].sessionIds, [viewer.sessionId]);
  });
  for (const reverse of [false, true]) await t.test(`${reverse ? "reverse" : "forward"} bilateral author blocking suppresses all metadata`, async () => {
    const s = await make(), message = await post(s.roomId, p);
    await privateMessages.blockUser(reverse ? p : v, reverse ? viewer.userId : peer.userId);
    try { assert.deepEqual(await targets(message.id), []); }
    finally { await privateMessages.unblockUser(reverse ? p : v, reverse ? viewer.userId : peer.userId); }
  });
  for (const status of ["removed", "restricted", "banned"] as const) await t.test(`${status} membership receives no event or preferences`, async () => {
    const s = await make(), message = await post(s.roomId);
    await core.changeMembership(a, { roomId: s.roomId, userId: viewer.userId, expectedGeneration: s.membership.membershipGeneration, expectedVersion: s.membership.version, membershipStatus: status });
    assert.deepEqual(await targets(message.id), []); assert.deepEqual(await preferences.getRooms(v, [s.roomId]), []);
    await assert.rejects(preferences.updateRoom(v, { roomId: s.roomId, context: s.current.context, preferences: { revision: "0", mode: "muted" } }), denied());
  });
  for (const age of ["under_18", "unknown"] as const) await t.test(`${age} identity cannot obtain group notification settings or delivery`, async () => {
    const s = await make(), message = await post(s.roomId);
    await f.pool.query('UPDATE messaging_profile SET "ageCategory"=$1 WHERE "userId"=$2', [age, viewer.userId]);
    try { assert.deepEqual(await targets(message.id), []); await assert.rejects(preferences.getGlobal(v), denied("NOT_AUTHORIZED")); }
    finally { await f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'adult\' WHERE "userId"=$1', [viewer.userId]); }
  });
  await t.test("confirmed session revocation excludes that device even when another valid session exists", async () => {
    const s = await make(), message = await post(s.roomId), sessionId = randomUUID();
    await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [sessionId, randomUUID(), viewer.userId]);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [sessionId]);
    assert.deepEqual(await targets(message.id, [viewer.userId], [sessionId]), []);
    const revoked = await chatActorFor({ userId: viewer.userId, sessionId }); await assert.rejects(preferences.getGlobal(revoked), denied("AUTHENTICATION_REQUIRED"));
    assert.equal((await targets(message.id, [viewer.userId], [viewer.sessionId])).length, 1);
    await f.pool.query('DELETE FROM session WHERE id=$1', [sessionId]);
  });
  for (const status of ["locked", "archived", "suspended"] as const) await t.test(`${status} room follows canonical current reading authority`, async () => {
    const s = await make(), message = await post(s.roomId);
    await core.changeRoomStatus(a, { roomId: s.roomId, expectedVersion: s.room.version, status });
    assert.equal((await targets(message.id)).length, status === "suspended" ? 0 : 1);
    if (status === "suspended") await assert.rejects(preferences.getRoom(v, { roomId: s.roomId }), denied());
  });
  for (const cause of ["owner unavailable", "viewer suspended", "expired room", "posting restriction"] as const) await t.test(cause + " preserves canonical eligibility", async () => {
    const s = await make(), message = await post(s.roomId);
    if (cause === "owner unavailable") await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'suspended\' WHERE "userId"=$1', [owner.userId]);
    if (cause === "viewer suspended") await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [viewer.userId]);
    if (cause === "expired room") {
      // A valid future timestamp just before the query demonstrates the actual
      // database expiry boundary without changing process or browser clocks.
      await f.pool.query('UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval \'1 millisecond\' WHERE id=$1', [s.roomId]);
      await waitForChatCondition(async () => (await f.pool.query<{ expired: boolean }>('SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [s.roomId])).rows[0].expired, "The authoritative room expiry was crossed.");
    }
    if (cause === "posting restriction") await core.updateRoom(o, { roomId: s.roomId, expectedVersion: s.room.version, postingMode: "owner_only" });
    try { assert.equal((await targets(message.id)).length, cause === "posting restriction" ? 1 : 0); }
    finally {
      if (cause === "owner unavailable") await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'verified\' WHERE "userId"=$1', [owner.userId]);
      if (cause === "viewer suspended") await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [viewer.userId]);
    }
  });
  await t.test("database constraints reject ownership, admission, invalid content and version rewrites", async () => {
    const s = await make(); await changeRoom(s.roomId, "muted"); await global();
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE account_group_notification_preference SET content=\'body\' WHERE "userId"=$1', [viewer.userId]));
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE account_group_notification_preference SET "userId"=$2 WHERE "userId"=$1', [viewer.userId, outsider.userId]));
    await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM account_group_notification_preference WHERE "userId"=$1', [viewer.userId]));
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_notification_preference SET "admissionAt"=clock_timestamp() WHERE "roomId"=$1 AND "identityId"=$2', [s.roomId, viewer.identityId]));
    await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM chat_room_notification_preference WHERE "roomId"=$1 AND "identityId"=$2', [s.roomId, viewer.identityId]));
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_notification_preference SET mode=\'enabled\',"muteUntil"=clock_timestamp() WHERE "roomId"=$1 AND "identityId"=$2', [s.roomId, viewer.identityId]));
    const before = await preferences.getGlobal(v);
    await f.pool.query('UPDATE account_group_notification_preference SET revision=999 WHERE "userId"=$1', [viewer.userId]);
    assert.equal((await preferences.getGlobal(v)).revision, before.revision);
  });
  await t.test("committed meaningful preferences produce private content-free events, rollback and no-ops produce none", async () => {
    const listener = await f.pool.connect(), events: Record<string, unknown>[] = [];
    const observe = (message: { payload?: string }) => { if (!message.payload) return; const value = JSON.parse(message.payload) as Record<string, unknown>; if (value.type === "chat.notifications.preference_changed") events.push(value); };
    listener.on("notification", observe);
    try {
      await listener.query("LISTEN tutorseekers_realtime");
      const s = await make(); await changeRoom(s.roomId, "muted");
      await waitForChatCondition(() => events.some(event => event.roomId === s.roomId), "Committed own room preference invalidation arrived.");
      const roomEvent = events.find(event => event.roomId === s.roomId)!;
      assert.deepEqual(Object.keys(roomEvent).sort(), ["eventId", "occurredAt", "roomId", "type", "userId", "version"]);
      assert.equal(roomEvent.userId, viewer.userId); assert(!JSON.stringify(roomEvent).includes("muted")); assert(!JSON.stringify(roomEvent).includes(s.room.name));
      await listener.query("BEGIN"); await listener.query('UPDATE account_group_notification_preference SET sound=NOT sound WHERE "userId"=$1', [viewer.userId]); await listener.query("ROLLBACK");
      const count = events.length; const current = await preferences.getGlobal(v); await preferences.updateGlobal(v, { enabled: current.enabled, sound: current.sound, content: current.content, revision: current.revision });
      await listener.query("SELECT 1"); assert.equal(events.length, count);
      await global({ sound: !current.sound });
      await waitForChatCondition(() => events.some(event => event.roomId === null && event.userId === viewer.userId), "Committed global preference invalidation arrived.");
      await global({ sound: false });
    } finally { await listener.query("UNLISTEN *"); listener.off("notification", observe); listener.release(); }
  });
  await t.test("set-based eligibility has one SQL statement for bounded connected populations", async () => {
    const s = await make(), message = await post(s.roomId);
    let queries = 0;
    const measured = createRoomGroupNotificationStore({ async connect() { const client = await f.pool.connect(); return new Proxy(client, { get(target, name) {
      if (name === "query") return (...args: unknown[]) => { queries++; return Reflect.apply(target.query, target, args); };
      const value = Reflect.get(target, name); return typeof value === "function" ? value.bind(target) : value;
    } }); } });
    const recipients = await measured.recipients([message.id], [viewer.userId, peer.userId, outsider.userId], [viewer.sessionId, peer.sessionId, outsider.sessionId]);
    assert.equal(queries, 1); assert.deepEqual(new Set(recipients.map(row => row.userId)), new Set([viewer.userId, peer.userId]));
    await assert.rejects(store.recipients(Array.from({ length: 33 }, () => randomUUID()), [viewer.userId]), /batch exceeded/);
  });
  await t.test("maximum supported UTF-16 account identity keeps private invalidations below 2048 UTF-8 bytes", async () => {
    const userId = "界".repeat(512), sessionId = randomUUID();
    await f.pool.query('INSERT INTO "user" (id,name,email,"emailVerified",role) VALUES($1,\'Fictional bounded account\',$2,true,\'student\')', [userId, `${randomUUID()}@example.test`]);
    await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [sessionId, randomUUID(), userId]);
    await f.pool.query('INSERT INTO messaging_profile ("userId","ageCategory","messagingStatus") VALUES($1,\'adult\',\'enabled\')', [userId]);
    const actor = await chatActorFor({ userId, sessionId }), listener = await f.pool.connect();
    let received: string | undefined;
    const observe = (message: { payload?: string }) => { if (message.payload && JSON.parse(message.payload).userId === userId) received = message.payload; };
    listener.on("notification", observe);
    try {
      await listener.query("LISTEN tutorseekers_realtime");
      await preferences.updateGlobal(actor, { revision: "0", enabled: false, sound: false, content: "generic" });
      await waitForChatCondition(() => received !== undefined, "Bounded multi-byte account preference invalidation arrived.");
      assert(Buffer.byteLength(received!, "utf8") <= 2048); assert.equal(JSON.parse(received!).type, "chat.notifications.preference_changed");
    } finally { await listener.query("UNLISTEN *"); listener.off("notification", observe); listener.release(); }
  });
  await t.test("account deletion erases private group preferences while preserving retired identity and message history", async () => {
    const retired = await seedChatMember(f.pool), actor = await chatActorFor(retired), s = await make();
    await core.joinRoom(actor, { roomId: s.roomId });
    const current = await preferences.getRoom(actor, { roomId: s.roomId });
    await preferences.updateGlobal(actor, { revision: "0", enabled: false, sound: true, content: "room_name" });
    await preferences.updateRoom(actor, { roomId: s.roomId, context: current.context, preferences: { revision: "0", mode: "muted" } });
    const message = await post(s.roomId, actor);
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [retired.userId]);
    const result = await f.pool.query(`SELECT
      (SELECT count(*)::int FROM account_group_notification_preference WHERE "userId"=$1) AS global,
      (SELECT count(*)::int FROM chat_room_notification_preference WHERE "identityId"=$2) AS rooms,
      (SELECT count(*)::int FROM messaging_identity WHERE id=$2 AND "userId" IS NULL) AS retired,
      (SELECT count(*)::int FROM chat_room_member WHERE "identityId"=$2 AND "roomId"=$3) AS members,
      (SELECT count(*)::int FROM chat_room_message WHERE id=$4 AND "senderIdentityId"=$2) AS messages`,
    [retired.userId, retired.identityId, s.roomId, message.id]);
    assert.deepEqual(result.rows, [{ global: 0, rooms: 0, retired: 1, members: 1, messages: 1 }]);
    await assert.rejects(preferences.getGlobal(actor), denied("AUTHENTICATION_REQUIRED"));
  });
  await t.test("realtime readiness requires enabled preference, revision and admission lifecycle triggers", async () => {
    const config = loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: f.connectionString, REALTIME_ALLOWED_ORIGINS: "http://localhost:3299", REALTIME_LOG_LEVEL: "error" });
    const authentication = createAuthenticationStore(config, { debug() {}, info() {}, warn() {}, error() {} });
    try {
      assert(await authentication.readiness());
      for (const [table, trigger] of [
        ["account_group_notification_preference", "account_group_notification_preference_changed"],
        ["account_group_notification_preference", "account_group_notification_preference_guard"],
        ["chat_room_notification_preference", "chat_room_notification_preference_changed"],
        ["chat_room_notification_preference", "chat_room_notification_preference_guard"],
        ["chat_room_member", "chat_notification_membership_admission_changed"],
        ["messaging_identity", "chat_notification_identity_retired"],
      ]) {
        await f.pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
        try { assert.equal(await authentication.readiness(), false, `${trigger} must be enabled before serving notification authority.`); }
        finally { await f.pool.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`); }
        assert(await authentication.readiness());
      }
    } finally { await authentication.close(); }
  });
});
