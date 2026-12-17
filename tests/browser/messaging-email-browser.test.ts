import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { Page } from "playwright-core";
import { isEmailNotificationPreference, type EmailNotificationPreference } from "../../shared/email-notifications.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../shared/messaging.js";
import { DEFAULT_EMAIL_POLICY } from "../../shared/server/email-config.js";
import { createEmailOutboxStore } from "../../shared/server/email-outbox.js";
import { createEmailProcessor } from "../../shared/server/email-processor.js";
import { createControlledEmailProvider } from "../email-notification-test-provider.js";
import { waitForAccountPageReady } from "./account-page-readiness.js";
import { fixture, until } from "./messaging-browser-fixture.js";

const directory = resolve(__dirname, "../../dist/messaging-email-browser");
const preferencePath = "/api/notifications/email/preferences";
const control = (page: Page) => page.getByRole("switch", { name: "Email notifications", exact: true });
const panel = (page: Page) => page.getByRole("region", { name: "Email notifications", exact: true });

function preference(value: unknown): EmailNotificationPreference {
  assert(isEmailNotificationPreference(value), "The email API returned a nonminimal or invalid own-preference DTO.");
  return value;
}

async function emailFixture(t: TestContext) {
  assert.equal(process.env.EMAIL_NOTIFICATIONS_ENABLED, "true", "Enable only the isolated test web application's email preference contract.");
  await mkdir(directory, { recursive: true });
  const environment = await fixture(t, { screenshotDirectory: resolve(directory, "screenshots") });
  // The supported fixture already supplies fictional trusted profile policy;
  // email verification is explicit test setup, never a product auth change.
  await environment.pool.query('UPDATE "user" SET "emailVerified"=true WHERE id=ANY($1::text[])', [[environment.members.student.userId, environment.members.tutor.userId, environment.members.minor.userId]]);
  return environment;
}

async function openSettings(page: Page, origin: string) {
  await page.goto(`${origin}/account`, { waitUntil: "domcontentloaded" });
  await panel(page).getByRole("heading", { name: "Email notifications", exact: true }).waitFor();
}

async function saved(page: Page, enabled: boolean, keyboard = false) {
  await until(() => control(page).isEnabled(), "The actual email preference did not become ready.");
  if (await control(page).isChecked() === enabled) return;
  if (keyboard) { await control(page).focus(); assert(await control(page).evaluate((node) => node === document.activeElement)); }
  const response = page.waitForResponse((value) => new URL(value.url()).pathname === preferencePath && value.request().method() === "PATCH");
  if (keyboard) await control(page).press("Space"); else await control(page).click();
  const received = await response;
  assert.equal(received.status(), 200);
  assert.equal(preference(await received.json()).emailNotificationsEnabled, enabled);
  await until(async () => await control(page).isEnabled() && await control(page).isChecked() === enabled, "The saved email preference did not settle after its authoritative response.");
}

test("email defaults off and real keyboard opt-in persists without changing push or public read sharing", { timeout: 90_000 }, async (t) => {
  const environment = await emailFixture(t), student = await environment.signIn("student");
  await openSettings(student.page, environment.web.origin);
  await until(() => control(student.page).isEnabled(), "The verified adult's email preference did not become usable.");
  assert.equal(await control(student.page).isChecked(), false);
  await panel(student.page).getByText("Receive an email when you have messages that you haven't read after 15 minutes.", { exact: true }).waitFor();
  const initial = await student.context.request.get(`${environment.web.origin}${preferencePath}`);
  assert.equal(initial.status(), 200); assert(initial.headers()["cache-control"]?.includes("no-store"));
  assert.deepEqual(preference(await initial.json()), { configured: true, eligible: true, emailVerified: true, emailNotificationsEnabled: false, version: "0", delayMinutes: 15 });
  const readGeneration = (await environment.pool.query('SELECT COALESCE((SELECT "readReceiptGeneration"::text FROM account_presence_preference WHERE "userId"=$1),\'0\') AS generation', [environment.members.student.userId])).rows[0].generation;
  await saved(student.page, true, true);
  await student.page.reload({ waitUntil: "domcontentloaded" });
  await until(async () => await control(student.page).isEnabled() && await control(student.page).isChecked(), "Email consent was not preserved after a real reload.");
  const row = (await environment.pool.query('SELECT "emailNotificationsEnabled","browserNotificationsEnabled","shareOnlinePresence","sendReadReceipts","readReceiptGeneration"::text AS generation FROM account_presence_preference WHERE "userId"=$1', [environment.members.student.userId])).rows[0];
  assert.deepEqual(row, { emailNotificationsEnabled: true, browserNotificationsEnabled: false, shareOnlinePresence: false, sendReadReceipts: false, generation: readGeneration });
  for (const width of [320, 1440]) {
    await student.page.setViewportSize({ width, height: 1000 });
    await panel(student.page).scrollIntoViewIfNeeded();
    assert(await control(student.page).isVisible());
    assert.equal(await student.page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }
  assert.equal(student.statistics.errors, 0);
  await writeFile(resolve(directory, "keyboard-and-independent-preferences.json"), `${JSON.stringify({ fictional: true, realAuthenticatedPreference: true, keyboard: true, defaultOff: true, reloadPreserved: true, pushAndReadUnchanged: true, viewports: [320, 1440], pageErrors: 0, externalEmailDelivery: false }, null, 2)}\n`);
});

test("independent profiles cannot overwrite newer email consent and foreign identity fields cannot change another member", { timeout: 120_000 }, async (t) => {
  const environment = await emailFixture(t), first = await environment.signIn("student"), second = await environment.signIn("student"), tutor = await environment.signIn("tutor");
  await openSettings(first.page, environment.web.origin); await openSettings(second.page, environment.web.origin);
  await until(async () => await control(first.page).isEnabled() && await control(second.page).isEnabled(), "Both real profiles did not load the original preference.");
  assert.equal(await control(second.page).isChecked(), false);
  await saved(first.page, true);
  await second.page.reload({ waitUntil: "domcontentloaded" });
  await until(async () => await control(second.page).isEnabled() && await control(second.page).isChecked(), "The second profile did not load the actual opt-in.");
  const headers = { Origin: environment.web.origin, "Sec-Fetch-Site": "same-origin" };
  const pattern = `**${preferencePath}`; let raced = false;
  await second.page.route(pattern, async (route) => {
    if (route.request().method() !== "PATCH" || raced) return route.continue();
    raced = true;
    // Keep the actual UI request unchanged while the independent authenticated
    // device commits two real consent changes. Its original CAS then genuinely
    // fails on the server; no fabricated status or preference DTO is supplied.
    const before = await first.context.request.get(`${environment.web.origin}${preferencePath}`);
    const current = preference(await before.json());
    const off = await first.context.request.patch(`${environment.web.origin}${preferencePath}`, { headers, data: { emailNotificationsEnabled: false, version: current.version } }); assert.equal(off.status(), 200);
    const on = await first.context.request.patch(`${environment.web.origin}${preferencePath}`, { headers, data: { emailNotificationsEnabled: true, version: preference(await off.json()).version } }); assert.equal(on.status(), 200);
    await route.fulfill({ response: await route.fetch() });
  });
  try {
    const rejected = second.page.waitForResponse((value) => new URL(value.url()).pathname === preferencePath && value.request().method() === "PATCH");
    await control(second.page).click(); assert.equal((await rejected).status(), 409);
    await panel(second.page).getByRole("alert").waitFor();
    assert.equal(await control(second.page).isChecked(), true, "A conflicted profile advertised an unsaved opt-out.");
  } finally { await second.page.unroute(pattern); }
  assert(raced);
  await panel(second.page).getByRole("button", { name: "Refresh email notification settings", exact: true }).click();
  await until(async () => await control(second.page).isEnabled() && await control(second.page).isChecked(), "An explicit refresh did not obtain the current saved preference.");
  const forged = await first.context.request.patch(`${environment.web.origin}${preferencePath}`, { headers, data: { emailNotificationsEnabled: false, version: "1", userId: environment.members.tutor.userId } });
  assert.equal(forged.status(), 400);
  const staleIdentity = await first.context.request.get(`${environment.web.origin}${preferencePath}`, { headers: { [messagingExpectedUserHeader]: environment.members.tutor.userId, [messagingExpectedSessionHeader]: "another-session" } });
  assert.equal(staleIdentity.status(), 401);
  const own = await tutor.context.request.get(`${environment.web.origin}${preferencePath}`);
  assert.equal(preference(await own.json()).emailNotificationsEnabled, false);
  await saved(second.page, false);
  await first.page.reload({ waitUntil: "domcontentloaded" });
  await until(async () => await control(first.page).isEnabled() && !await control(first.page).isChecked(), "The other device's saved opt-out was not observed by a fresh document.");
  assert.equal(first.statistics.errors + second.statistics.errors + tutor.statistics.errors, 0);
});

test("unverified email and under-18 policy deny both real email controls and direct authenticated opt-in", { timeout: 90_000 }, async (t) => {
  const environment = await emailFixture(t);
  await environment.pool.query('UPDATE "user" SET "emailVerified"=false WHERE id=$1', [environment.members.student.userId]);
  for (const key of ["student", "minor"] as const) {
    const member = await environment.signIn(key); await openSettings(member.page, environment.web.origin);
    await panel(member.page).getByText(key === "student" ? "Your email address must be verified before you can receive message notifications." : "Email notifications are only available to eligible adult accounts.", { exact: true }).waitFor();
    assert.equal(await control(member.page).isDisabled(), true);
    assert.equal(await control(member.page).isChecked(), false);
    const loaded = await member.context.request.get(`${environment.web.origin}${preferencePath}`); assert.equal(loaded.status(), 200);
    const current = preference(await loaded.json()); assert(key === "student" ? !current.emailVerified : !current.eligible);
    const response = await member.context.request.patch(`${environment.web.origin}${preferencePath}`, { headers: { Origin: environment.web.origin, "Sec-Fetch-Site": "same-origin" }, data: { emailNotificationsEnabled: true, version: current.version } });
    assert.equal(response.status(), 403);
    assert.equal(member.statistics.errors, 0);
  }
  assert.equal((await environment.pool.query('SELECT count(*)::int AS amount FROM account_presence_preference WHERE "emailNotificationsEnabled"')).rows[0].amount, 0);
});

test("a real HTTP message queues a private generic captured email after the opted-in recipient closes their application tab", { timeout: 120_000 }, async (t) => {
  const environment = await emailFixture(t), student = await environment.signIn("student"), tutor = await environment.signIn("tutor");
  await openSettings(student.page, environment.web.origin); await saved(student.page, true);
  assert.equal((await environment.pool.query("SELECT 1 FROM email_notification_intent")).rowCount, 0, "Account opt-in backfilled the fixture's historical unread messages.");
  const conversationId = environment.conversations.maths;
  const cursor = async () => (await environment.pool.query<{ sequence: string }>('SELECT participant."lastReadSequence"::text AS sequence FROM conversation_participant participant JOIN messaging_identity identity ON identity.id=participant."identityId" WHERE participant."conversationId"=$1 AND identity."userId"=$2', [conversationId, environment.members.student.userId])).rows[0].sequence;
  const beforeRead = await cursor(), beforeReceipts = (await environment.pool.query<{ amount: number }>('SELECT count(*)::int AS amount FROM conversation_receipt WHERE "conversationId"=$1', [conversationId])).rows[0].amount;
  await student.page.close();
  const privateBody = "Fictional private HTTP email source that must never enter the notification body.";
  const message = await environment.send(tutor.context, privateBody, conversationId);
  const intents = (await environment.pool.query<{ messageId: string; status: string }>('SELECT "messageId",status FROM email_notification_intent WHERE "recipientUserId"=$1', [environment.members.student.userId])).rows;
  assert.deepEqual(intents, [{ messageId: message.id, status: "pending" }]);
  const provider = createControlledEmailProvider(), worker = createEmailProcessor({ store: createEmailOutboxStore(environment.pool, { controlledClock: true }), provider: provider.provider, policy: DEFAULT_EMAIL_POLICY, from: "TutorSeekers <capture@example.test>", baseUrl: environment.web.origin, addressHashKey: randomBytes(32).toString("base64url"), now: () => Date.now() + DEFAULT_EMAIL_POLICY.delayMs + 2_000, random: () => 0 });
  try {
    await worker.runOnce(); assert.equal(provider.diagnostics().accepted, 1); assert.equal(provider.diagnostics().requests, 1);
    const email = provider.requests()[0];
    assert(email.to === environment.members.student.email, "The email did not use the authoritative recipient address.");
    for (const secret of [privateBody, "GCSE Mathematics tuition", environment.members.tutor.name, environment.members.student.name, environment.members.tutor.email, conversationId]) assert(!email.html.includes(secret) && !email.text.includes(secret) && !email.subject.includes(secret));
    assert(email.text.includes(`View messages: ${environment.web.origin}/messages`));
    assert(email.text.includes(`Manage notification preferences: ${environment.web.origin}/account?returnTo=notifications#notifications-heading`));
    assert.equal(await cursor(), beforeRead);
    assert.equal((await environment.pool.query<{ amount: number }>('SELECT count(*)::int AS amount FROM conversation_receipt WHERE "conversationId"=$1', [conversationId])).rows[0].amount, beforeReceipts);
    assert.equal((await environment.pool.query<{ status: string }>('SELECT status FROM email_notification_intent WHERE "messageId"=$1', [message.id])).rows[0].status, "covered");
    assert.equal(student.statistics.errors + tutor.statistics.errors, 0);
    await writeFile(resolve(directory, "http-message-closed-tab-capture.json"), `${JSON.stringify({ fictional: true, realAuthenticatedMessagePost: true, closedRecipientTab: true, newSources: 1, providerSubmissions: 1, genericContent: true, privateReadUnchanged: true, publicReceiptsUnchanged: true, externalNetworkRequests: 0, realEmailDelivery: false }, null, 2)}\n`);
  } finally { provider.close(); await worker.stop(); }
});

test("the signed-out email Messages destination uses real password authentication and returns to the protected inbox", { timeout: 90_000 }, async (t) => {
  const environment = await emailFixture(t), student = await environment.signIn("student");
  await environment.signOutThroughUi(student.page);
  await student.page.goto(`${environment.web.origin}/messages`, { waitUntil: "domcontentloaded" });
  await student.page.waitForURL((url) => url.origin === environment.web.origin && url.pathname === "/account" && url.searchParams.get("returnTo") === "messages");
  assert.equal(await student.page.getByRole("list", { name: "Conversation messages", exact: true }).count(), 0);
  await environment.authenticate(student.page, "student", { destination: "/messages" });
  assert.equal(student.page.url(), `${environment.web.origin}/messages`);
  await student.page.getByRole("heading", { name: "Messages", exact: true }).waitFor();
  assert.equal(student.statistics.errors, 0);
});

test("the email preferences link returns through authentication to Notifications and never changes preferences through GET", { timeout: 90_000 }, async (t) => {
  const environment = await emailFixture(t), student = await environment.signIn("student");
  await openSettings(student.page, environment.web.origin); await saved(student.page, true);
  const before = preference(await (await student.context.request.get(`${environment.web.origin}${preferencePath}`)).json());
  await environment.signOutThroughUi(student.page);
  await waitForAccountPageReady(student.page, environment.web);
  await student.page.goto(`${environment.web.origin}/account?returnTo=notifications#notifications-heading`, { waitUntil: "domcontentloaded" });
  await environment.authenticate(student.page, "student", { destination: "/account#notifications-heading" });
  await panel(student.page).getByRole("heading", { name: "Email notifications", exact: true }).waitFor();
  await until(() => control(student.page).isEnabled(), "The authenticated Notifications destination did not become ready.");
  assert.equal(await control(student.page).isChecked(), true);
  const status = await student.context.request.get(`${environment.web.origin}${preferencePath}`);
  const after = preference(await status.json()); assert.equal(after.emailNotificationsEnabled, true); assert.equal(after.version, before.version);
  assert.equal(student.statistics.errors, 0);
});

test("an arbitrary external authentication return target cannot redirect the actual password sign-in away from the app", { timeout: 90_000 }, async (t) => {
  const environment = await emailFixture(t), student = await environment.signIn("student");
  await environment.signOutThroughUi(student.page);
  await student.page.goto(`${environment.web.origin}/account?returnTo=${encodeURIComponent("https://attacker.example.test/private")}`, { waitUntil: "domcontentloaded" });
  await environment.authenticate(student.page, "student");
  assert.equal(student.page.url(), `${environment.web.origin}/dashboard`);
  assert.equal(student.statistics.errors, 0);
});
