import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { betterAuth } from "better-auth";
import { isBrowserPushStatus, pushDeviceHeader, type BrowserPushRegistrationInput, type BrowserPushStatus, type BrowserPushSubscription } from "../../shared/browser-push.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { createPushRepository, BrowserPushError } from "../../src/lib/push/repository.js";
import { createBrowserPushApi } from "../../src/lib/push/api.js";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { createMessagingActorResolver } from "../../src/lib/messaging/actor.js";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { messagingActorFor, messagingFixture, seedMessagingMember, type MessagingMemberFixture } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
function subscription(): BrowserPushSubscription { const curve = createECDH("prime256v1"); curve.generateKeys(); return { endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, expirationTime: null, keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } }; }
const expectCode = (code: string) => (error: unknown) => error instanceof BrowserPushError && error.code === code;

test("real push subscription API preserves consent, current sessions, encrypted devices and transactional revocation", { timeout: 120_000 }, async (t) => {
  const f = await messagingFixture(t), codec = createPushCredentialCodec(randomBytes(32).toString("base64url")), key = subscription().keys.p256dh;
  const repository = createPushRepository(f.pool, { configured: true, vapidPublicKey: key, codec });
  const disabled = createPushRepository(f.pool, { configured: false, vapidPublicKey: null });
  const adult = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" });
  const actor = await messagingActorFor(adult), tutorActor = await messagingActorFor(tutor);
  const enable = async (member: MessagingMemberFixture) => { const trusted = await messagingActorFor(member), current = await repository.get(trusted); return repository.preference(trusted, { browserNotificationsEnabled: true, version: current.version }); };
  const register = async (member: MessagingMemberFixture, input?: Partial<BrowserPushRegistrationInput>) => { const trusted = await messagingActorFor(member), current = await repository.get(trusted); const request = { deviceId: randomUUID(), expectedGeneration: null, version: current.version, subscription: subscription(), ...input }; return { request, result: await repository.register(trusted, request) }; };

  await t.test("lazy defaults expose no subscription secrets and leave legacy privacy v1/v2 DTOs exact", async () => {
    const value = await repository.get(actor); assert(isBrowserPushStatus(value)); assert.deepEqual(value, { configured: true, eligible: true, browserNotificationsEnabled: false, version: "0", deviceCount: 0, currentDevice: null, registrationGeneration: null, vapidPublicKey: key, ownerToken: codec.ownerToken(adult.userId, adult.sessionId) });
    assert.equal((await f.pool.query("SELECT 1 FROM account_presence_preference")).rowCount, 0);
    const privacy = createAccountPrivacyRepository(f.pool);
    assert.deepEqual(await privacy.get(actor), { eligible: true, shareOnlinePresence: false, version: "0" });
    assert.deepEqual(await privacy.getV2(actor), { eligible: true, shareOnlinePresence: false, sendReadReceipts: false, version: "0" });
  });

  await t.test("trusted adult students, verified tutors and guardians can opt in without subscribing implicitly", async () => {
    for (const member of [adult, tutor, guardian]) { const value = await enable(member); assert.equal(value.browserNotificationsEnabled, true); assert.equal(value.deviceCount, 0); assert.equal(value.version, "1"); }
  });

  await t.test("unknown/minor/admin/unverified/restricted/banned members cannot opt in or register but may disable", async () => {
    for (const options of [{ ageCategory: "unknown" }, { ageCategory: "under_18" }, { role: "admin" }, { role: "tutor", tutorVerificationStatus: "pending" }, { messagingStatus: "restricted" }, { banned: true }, { noProfile: true }] as const) {
      const member = await seedMessagingMember(f.pool, options), trusted = await messagingActorFor(member); const current = await repository.get(trusted); assert.equal(current.eligible, false);
      await assert.rejects(repository.preference(trusted, { browserNotificationsEnabled: true, version: "0" }), expectCode("FORBIDDEN"));
      await assert.rejects(repository.register(trusted, { deviceId: randomUUID(), expectedGeneration: null, version: "0", subscription: subscription() }), expectCode("FORBIDDEN"));
      assert.equal((await repository.disableAll(trusted, "0")).browserNotificationsEnabled, false);
    }
  });

  await t.test("presence/read consent and read generation survive push changes, with one shared optimistic CAS winner", async () => {
    const privacy = createAccountPrivacyRepository(f.pool), member = await seedMessagingMember(f.pool), trusted = await messagingActorFor(member);
    await privacy.updateV2(trusted, { shareOnlinePresence: true, sendReadReceipts: true, version: "0" });
    const generation = (await f.pool.query('SELECT "readReceiptGeneration"::text AS generation FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0].generation;
    const results = await Promise.allSettled([repository.preference(trusted, { browserNotificationsEnabled: true, version: "1" }), privacy.update(trusted, { shareOnlinePresence: false, version: "1" })]);
    assert.equal(results.filter((value) => value.status === "fulfilled").length, 1); assert.equal(results.filter((value) => value.status === "rejected").length, 1);
    const saved = (await f.pool.query('SELECT "sendReadReceipts","readReceiptGeneration"::text AS generation,version::text FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0]; assert.equal(saved.sendReadReceipts, true); assert.equal(saved.generation, generation); assert.equal(saved.version, "2");
  });

  await t.test("registration encrypts native secrets and identical retries preserve the exact generation and row", async () => {
    const { request, result } = await register(adult); assert(result.currentDevice); assert.equal(result.registrationGeneration, result.currentDevice.generation);
    const before = (await f.pool.query("SELECT * FROM push_subscription WHERE id=$1", [result.currentDevice.registrationId])).rows[0]; assert.equal(before.endpointFingerprint, codec.fingerprint(request.subscription.endpoint)); assert.deepEqual(codec.decrypt(before.credentialsCiphertext), request.subscription);
    assert(!JSON.stringify(before).includes(request.subscription.endpoint)); assert(!JSON.stringify(before).includes(request.subscription.keys.auth));
    const retry = await repository.register(actor, request); assert.deepEqual(retry.currentDevice, result.currentDevice);
    assert.deepEqual((await f.pool.query("SELECT * FROM push_subscription WHERE id=$1", [result.currentDevice.registrationId])).rows[0], before);
    const foreign = await repository.get(tutorActor, { deviceId: request.deviceId }); assert.equal(foreign.registrationGeneration, null); assert.equal(foreign.currentDevice, null);
  });

  await t.test("current-device removal returns a rotated tombstone and preserves independent devices", async () => {
    const first = await register(adult), second = await register(adult), generation = first.result.currentDevice!.generation;
    assert.deepEqual(await repository.remove(tutorActor, { deviceId: first.request.deviceId, generation }), { revoked: true, generation: null });
    const removed = await repository.remove(actor, { deviceId: first.request.deviceId, generation }); assert(removed.generation); assert.notEqual(removed.generation, generation);
    const state = await repository.get(actor, { deviceId: first.request.deviceId }); assert.equal(state.currentDevice, null); assert.equal(state.registrationGeneration, removed.generation);
    assert((await repository.get(actor, { deviceId: second.request.deviceId })).currentDevice);
    await assert.rejects(repository.register(actor, { ...first.request, expectedGeneration: generation }), expectCode("DEVICE_CONFLICT"));
    assert((await repository.register(actor, { ...first.request, expectedGeneration: removed.generation })).currentDevice);
  });

  await t.test("explicit account handoff requires the latest generation and same-endpoint key possession", async () => {
    const first = await register(adult), currentGeneration = first.result.currentDevice!.generation;
    await assert.rejects(repository.register(tutorActor, { ...first.request, version: "1", expectedGeneration: null }), expectCode("DEVICE_CONFLICT"));
    const wrongKeys = subscription(); await assert.rejects(repository.register(tutorActor, { ...first.request, version: "1", expectedGeneration: currentGeneration, subscription: { ...wrongKeys, endpoint: first.request.subscription.endpoint } }), expectCode("DEVICE_CONFLICT"));
    const rebound = await repository.register(tutorActor, { ...first.request, version: "1", expectedGeneration: currentGeneration }); assert(rebound.currentDevice); assert.notEqual(rebound.currentDevice.generation, currentGeneration);
    assert.deepEqual(await repository.remove(actor, { deviceId: first.request.deviceId, generation: currentGeneration }), { revoked: true, generation: null });
    await assert.rejects(repository.register(actor, { ...first.request, expectedGeneration: currentGeneration }), expectCode("DEVICE_CONFLICT"));
    const replacement = await repository.register(actor, { ...first.request, expectedGeneration: rebound.currentDevice.generation, subscription: subscription() }); assert(replacement.currentDevice);
    assert.equal((await f.pool.query('SELECT "userId" FROM push_subscription WHERE "deviceId"=$1', [first.request.deviceId])).rows[0].userId, adult.userId);
  });

  await t.test("ten-device cap remains atomic under concurrent eleventh registration", async () => {
    const member = await seedMessagingMember(f.pool); await enable(member); const trusted = await messagingActorFor(member);
    for (let index = 0; index < 9; index++) await register(member);
    const results = await Promise.allSettled([register(member), register(member)]); assert.equal(results.filter((value) => value.status === "fulfilled").length, 1); const rejected = results.find((value) => value.status === "rejected"); assert(rejected?.status === "rejected" && expectCode("DEVICE_LIMIT")(rejected.reason));
    assert.equal((await repository.get(trusted)).deviceCount, 10);
  });

  await t.test("native session deletion cascades devices, while an independent session remains authorised", async () => {
    const member = await seedMessagingMember(f.pool); await enable(member); const first = await register(member);
    const second = { ...member, sessionId: randomUUID() }; await f.pool.query('INSERT INTO session(id,"userId",token,"expiresAt","updatedAt") VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',clock_timestamp())', [second.sessionId, second.userId, randomUUID()]);
    const independent = await register(second); await f.pool.query("DELETE FROM session WHERE id=$1", [member.sessionId]);
    assert.equal((await f.pool.query("SELECT 1 FROM push_subscription WHERE id=$1", [first.result.currentDevice!.registrationId])).rowCount, 0);
    await assert.rejects(repository.get(await messagingActorFor(member)), expectCode("AUTHENTICATION_REQUIRED"));
    assert((await repository.get(await messagingActorFor(second), { deviceId: independent.request.deviceId })).currentDevice);
    const recreated = await repository.register(await messagingActorFor(second), { ...first.request, version: "1", expectedGeneration: first.result.currentDevice!.generation }); assert(recreated.currentDevice);
  });

  await t.test("account opt-out rotates all devices and cancels pending/leased work transactionally", async () => {
    const member = await seedMessagingMember(f.pool); await enable(member); const trusted = await messagingActorFor(member), first = await register(member), second = await register(member);
    const conversation = (await createMessagingRepository(f.pool).createConversation(trusted, { tutorUserId: tutor.userId, subject: "Fictional push fixture", initialMessage: "Fictional message", clientMessageId: randomUUID() })).conversation.id;
    for (const [index, item] of [first, second].entries()) await f.pool.query(`INSERT INTO push_notification_job("subscriptionId","subscriptionGeneration","recipientUserId","conversationId","firstSequence","lastSequence",status,"availableAt","expiresAt","leaseToken","leaseUntil") VALUES($1,$2,$3,$4,1,1,$5,clock_timestamp(),clock_timestamp()+interval '1 day',$6,$7)`, [item.result.currentDevice!.registrationId, item.result.currentDevice!.generation, member.userId, conversation, index ? "leased" : "pending", index ? randomUUID() : null, index ? new Date(Date.now() + 60_000) : null]);
    const off = await repository.disableAll(trusted, "1", { deviceId: first.request.deviceId }); assert.equal(off.browserNotificationsEnabled, false); assert.equal(off.deviceCount, 0); assert(off.registrationGeneration); assert.notEqual(off.registrationGeneration, first.result.currentDevice!.generation);
    const jobs = (await f.pool.query('SELECT status,"leaseToken","leaseUntil" FROM push_notification_job WHERE "recipientUserId"=$1', [member.userId])).rows; assert.equal(jobs.length, 2); for (const job of jobs) assert.deepEqual(job, { status: "cancelled", leaseToken: null, leaseUntil: null });
    await repository.preference(trusted, { browserNotificationsEnabled: true, version: "2" });
    await assert.rejects(repository.register(trusted, first.request), expectCode("PREFERENCE_CONFLICT"));
    await assert.rejects(repository.register(trusted, { ...first.request, version: "3", expectedGeneration: first.result.currentDevice!.generation }), expectCode("DEVICE_CONFLICT"));
  });

  await t.test("direct SQL opt-out has the same generation invalidation and survives rollback atomically", async () => {
    const member = await seedMessagingMember(f.pool); await enable(member); const item = await register(member), connection = await f.pool.connect();
    try { await connection.query("BEGIN"); await connection.query('UPDATE account_presence_preference SET "browserNotificationsEnabled"=false WHERE "userId"=$1', [member.userId]); assert.equal((await connection.query('SELECT "revokedAt" IS NOT NULL AS revoked FROM push_subscription WHERE "deviceId"=$1', [item.request.deviceId])).rows[0].revoked, true); await connection.query("ROLLBACK"); } finally { connection.release(); }
    assert((await repository.get(await messagingActorFor(member), { deviceId: item.request.deviceId })).currentDevice);
    await f.pool.query('UPDATE account_presence_preference SET "browserNotificationsEnabled"=false WHERE "userId"=$1', [member.userId]); assert.equal((await repository.get(await messagingActorFor(member), { deviceId: item.request.deviceId })).currentDevice, null);
  });

  await t.test("endpoint throttling is shared across accounts and persists independently of rejected registrations", async () => {
    const endpoint = subscription().endpoint;
    for (let index = 0; index < 20; index++) assert.equal((await repository.endpointRate(index % 2 ? actor : tutorActor, endpoint)).allowed, true);
    const limited = await repository.endpointRate(actor, endpoint); assert.equal(limited.allowed, false); assert(limited.retryAfter > 0 && limited.retryAfter <= 60);
    const row = (await f.pool.query('SELECT "endpointFingerprint","requestCount" FROM push_endpoint_rate_limit WHERE "endpointFingerprint"=$1', [codec.fingerprint(endpoint)])).rows[0]; assert.equal(row.requestCount, 21); assert(!JSON.stringify(row).includes(endpoint));
    assert.equal((await repository.rateLimit(actor, "push-register", 1)).allowed, true); assert.equal((await repository.rateLimit(actor, "push-register", 1)).allowed, false);
  });

  await t.test("expired sessions fail current authority and optional missing configuration affects only push opt-in", async () => {
    const member = await seedMessagingMember(f.pool), trusted = await messagingActorFor(member);
    const status = await disabled.get(trusted); assert.equal(status.configured, false); assert.equal(status.vapidPublicKey, null);
    await assert.rejects(disabled.preference(trusted, { browserNotificationsEnabled: true, version: "0" }), expectCode("UNAVAILABLE")); assert.equal((await disabled.disableAll(trusted, "0")).browserNotificationsEnabled, false);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [member.sessionId]); await assert.rejects(repository.get(trusted), expectCode("AUTHENTICATION_REQUIRED"));
  });

  await t.test("real Better Auth cookies authenticate push HTTP handlers and reject a stale account/session hint", async () => {
    const auth = betterAuth(createAuthOptions({ database: f.pool, baseURL: origin, secret: randomBytes(32).toString("hex") }));
    const signup = await auth.api.signUpEmail({ headers: new Headers({ origin }), body: { email: `${randomUUID()}@example.test`, password: randomBytes(24).toString("base64url"), name: "Fictional push member" }, asResponse: true }); assert.equal(signup.status, 200);
    const cookie = signup.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join(";"), resolver = createMessagingActorResolver((headers) => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
    const api = createBrowserPushApi({ async getService(headers) { return { actor: await resolver(headers), repository }; }, trustedOrigins: () => [origin] });
    const response = await api.status(new Request(`${origin}/api/notifications/push/status`, { headers: { cookie, [pushDeviceHeader]: randomUUID() } })); assert.equal(response.status, 200); const dto: BrowserPushStatus = await response.json(); assert(isBrowserPushStatus(dto)); assert.equal(dto.eligible, false); assert.equal(response.headers.get("cache-control"), "no-store");
    const denied = await api.preferences(new Request(`${origin}/api/notifications/push/preferences`, { method: "PATCH", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ browserNotificationsEnabled: true, version: "0" }) })); assert.equal(denied.status, 403);
    assert.equal((await api.status(new Request(`${origin}/api/notifications/push/status`))).status, 401);
  });
});
