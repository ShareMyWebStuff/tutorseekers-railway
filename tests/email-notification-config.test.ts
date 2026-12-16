import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { DEFAULT_EMAIL_POLICY, emailNotificationPolicy, loadEmailProcessorConfig, loadEmailWebConfig, trustedEmailBaseUrl } from "../shared/server/email-config.js";
import { emailAddressFingerprint, emailRequestFingerprint, emailRetryAt } from "../shared/server/email-processor.js";

const environment = () => ({ NODE_ENV: "production", EMAIL_NOTIFICATIONS_ENABLED: "true", EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_disposable_tests_only", EMAIL_FROM: "TutorSeekers <notifications@example.test>", BETTER_AUTH_URL: "https://tutoring.example.test", DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1/tutorseekers_messaging_test", EMAIL_NOTIFICATION_ADDRESS_HASH_KEY: randomBytes(32).toString("base64url") });
test("optional email defaults preserve the independent fifteen-minute, hourly and rolling-day policies", () => {
  assert.equal(loadEmailProcessorConfig({}).enabled, false);
  assert.equal(DEFAULT_EMAIL_POLICY.delayMs, 900_000); assert.equal(DEFAULT_EMAIL_POLICY.minIntervalMs, 3_600_000); assert.equal(DEFAULT_EMAIL_POLICY.maxPer24Hours, 3);
  assert.deepEqual(emailNotificationPolicy({}), DEFAULT_EMAIL_POLICY);
  const configured = emailNotificationPolicy({ EMAIL_NOTIFICATION_DELAY_MINUTES: "2", EMAIL_NOTIFICATION_MIN_INTERVAL_MINUTES: "7", EMAIL_NOTIFICATION_MAX_PER_24_HOURS: "4", EMAIL_NOTIFICATION_BATCH_SIZE: "9", EMAIL_NOTIFICATION_MAX_ATTEMPTS: "3" });
  assert.equal(configured.delayMs, 120_000); assert.equal(configured.minIntervalMs, 420_000); assert.equal(configured.maxPer24Hours, 4); assert.equal(configured.batchSize, 9); assert.equal(configured.maxAttempts, 3);
});
test("missing or malformed provider secrets disable email without throwing through ordinary service configuration", () => {
  for (const change of [{ RESEND_API_KEY: "" }, { EMAIL_NOTIFICATION_ADDRESS_HASH_KEY: "not-a-key" }, { EMAIL_PROVIDER: "unknown" }, { DATABASE_URL: "https://not-postgres.test" }, { RESEND_DEBUG: "TRUE" }, { EMAIL_NOTIFICATION_MAX_ATTEMPTS: "0" }]) {
    assert.deepEqual(loadEmailProcessorConfig({ ...environment(), ...change }), { enabled: false, reason: "configuration" });
  }
  assert.equal(loadEmailProcessorConfig(environment()).enabled, true);
});
test("production cannot silently substitute the local logging provider for real delivery", () => {
  assert.deepEqual(loadEmailProcessorConfig({ ...environment(), EMAIL_PROVIDER: "log" }), { enabled: false, reason: "configuration" });
  const local = loadEmailProcessorConfig({ ...environment(), NODE_ENV: "development", EMAIL_PROVIDER: "log", RESEND_API_KEY: "", EMAIL_FROM: "", BETTER_AUTH_URL: "http://localhost:3000" });
  assert(local.enabled && local.provider === "log");
});
test("web preferences need no signing or sending secret and allow a real loopback production-build preview", () => {
  assert.deepEqual(loadEmailWebConfig({ NODE_ENV: "production", EMAIL_NOTIFICATIONS_ENABLED: "true", BETTER_AUTH_URL: "http://localhost:3000" }), { configured: true, delayMinutes: 15 });
  assert.deepEqual(loadEmailWebConfig({ ...environment(), EMAIL_NOTIFICATION_DELAY_MINUTES: "25" }), { configured: true, delayMinutes: 25 });
  assert.deepEqual(loadEmailWebConfig({ EMAIL_NOTIFICATIONS_ENABLED: "true", BETTER_AUTH_URL: "https://example.test", EMAIL_NOTIFICATION_DELAY_MINUTES: "0" }), { configured: false, delayMinutes: 15 });
});
test("sender validation accepts one trusted mailbox and rejects injection or multiple recipients", () => {
  for (const from of ["not-an-address", "notifications@example.test\u0000", "a@example.test,b@example.test", "Tutor <a@example.test> <b@example.test>", "Tutor\r\nBcc: private@example.test", "Tutor <bad address@example.test>", "Bad,a@other.test <notifications@example.test>"]) assert.equal(loadEmailProcessorConfig({ ...environment(), EMAIL_FROM: from }).enabled, false);
  assert.equal(loadEmailProcessorConfig({ ...environment(), EMAIL_FROM: "notifications@example.test" }).enabled, true);
});
test("a dedicated email database principal may use another host but cannot name another application database", () => {
  assert.equal(loadEmailProcessorConfig({ ...environment(), EMAIL_NOTIFICATION_DATABASE_URL: "postgresql://email:fixture@db.internal/tutorseekers_messaging_test" }).enabled, true);
  assert.equal(loadEmailProcessorConfig({ ...environment(), EMAIL_NOTIFICATION_DATABASE_URL: "postgresql://email:fixture@db.internal/another_database" }).enabled, false);
  assert.equal(loadEmailProcessorConfig({ ...environment(), EMAIL_NOTIFICATION_DATABASE_URL: "postgresql://email:fixture@db.internal/tutorseekers_messaging_test?database=another_database" }).enabled, false);
});
test("email links use explicit trusted origins without credentials, private paths or arbitrary HTTP hosts", () => {
  for (const origin of ["https://u:p@example.test", "https://example.test/messages", "https://example.test?next=/", "https://example.test/#fragment", "http://example.test", " https://example.test", "https://example.test\\evil"]) assert.throws(() => trustedEmailBaseUrl(origin));
  assert.equal(trustedEmailBaseUrl("https://example.test/", true), "https://example.test");
  assert.throws(() => trustedEmailBaseUrl("http://localhost:3000", true));
});
test("email scheduling settings reject malformed or unbounded server input", () => {
  for (const raw of ["-1", "NaN", "1.5", "Infinity", "10081"]) assert.throws(() => emailNotificationPolicy({ EMAIL_NOTIFICATION_DELAY_MINUTES: raw }));
  assert.throws(() => emailNotificationPolicy({ EMAIL_NOTIFICATION_CONCURRENCY: "5" }));
  assert.throws(() => emailNotificationPolicy({ EMAIL_NOTIFICATION_MAX_PER_24_HOURS: "101" }));
});
test("retry times use the finite minute/five-minute/fifteen-minute/hour/six-hour schedule and respect Retry-After", () => {
  const at = 1_800_000_000_000;
  assert.deepEqual([1, 2, 3, 4, 5].map((attempt) => emailRetryAt(attempt, at, undefined, () => 0) - at), [60_000, 300_000, 900_000, 3_600_000, 21_600_000]);
  assert.equal(emailRetryAt(1, at, "120", () => 0), at + 120_000);
  assert.equal(emailRetryAt(1, at, new Date(at + 180_000).toUTCString(), () => 0), at + 180_000);
  assert.equal(emailRetryAt(1, at, undefined, () => 1), at + 66_000);
});
test("address and request fingerprints are independent keyed domains and cannot disclose stored addresses", () => {
  const key = randomBytes(32).toString("base64url"), other = randomBytes(32).toString("base64url");
  const email = "Fictional.Member@example.test", address = emailAddressFingerprint(email, key);
  assert.match(address, /^[a-f0-9]{64}$/); assert.equal(address, emailAddressFingerprint(email.toLowerCase(), key)); assert.notEqual(address, emailAddressFingerprint(email, other));
  const payload = { to: email, from: "notifications@example.test", subject: "Generic reminder", html: "<p>Generic</p>", text: "Generic" };
  assert.notEqual(address, emailRequestFingerprint(payload, key)); assert.notEqual(emailRequestFingerprint(payload, key), emailRequestFingerprint({ ...payload, to: "another@example.test" }, key));
  assert.notEqual(emailRequestFingerprint(payload, key), emailRequestFingerprint({ ...payload, html: "<p>Changed generic template</p>" }, key));
});
