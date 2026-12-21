import assert from "node:assert/strict";
import { test } from "node:test";
import { isSafeguardingAlertSummary, type SafeguardingAlertSummary } from "../shared/chat-safeguarding-alerts";
import { readSafeguardingReminderConfig, safeguardingReminderSettings, SafeguardingReminderConfigError } from "../src/lib/chat-rooms/safeguarding-reminders";
import { createSafeguardingController, safeguardingNotificationApplies, type SafeguardingClock } from "../src/lib/chat-rooms/client/safeguarding-controller";
import { MessagingClientError } from "../src/lib/messaging/client/errors";
import { createSafeguardingSummaryApi } from "../src/lib/chat-rooms/client/moderation-api";
import { validateModerationQueue } from "../src/lib/chat-rooms/moderation-validation";
import { moderationQueryString } from "../shared/chat-safeguarding";

const base: SafeguardingAlertSummary = { outstanding: "35", urgent: "2", unassigned: "10", urgentUnassigned: "0", highUnassigned: "0", longRunning: "0", attention: "0", reminderStatus: "enabled", nextReminderAt: null, asOf: "2026-12-20T12:00:00.000Z", change: "a".repeat(32) };
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function fixture() {
  let now = 0, id = 0, calls = 0;
  let respond: (signal: AbortSignal) => Promise<unknown> = async () => base;
  const timers = new Map<number, { at: number; work(): void }>(), claims: string[] = [], signals: AbortSignal[] = [];
  const clock: SafeguardingClock = { now: () => now, setTimeout(work, delay) { const key = ++id; timers.set(key, { at: now + delay, work }); return key; }, clearTimeout(key) { timers.delete(key as number); } };
  const controller = createSafeguardingController({ clock, load: signal => { calls++; signals.push(signal); return respond(signal); }, claim: key => { claims.push(key); return true; } });
  const advance = async (ms = 100) => { now += ms; for (const [key, timer] of [...timers]) if (timer.at <= now) { timers.delete(key); timer.work(); } await flush(); };
  return { controller, timers, claims, signals, advance, calls: () => calls, response(value: typeof respond) { respond = value; }, async start() { controller.start(); controller.recover(); await advance(); } };
}
const enabled = { SAFEGUARDING_REMINDERS_ENABLED: "true", SAFEGUARDING_URGENT_UNASSIGNED_MINUTES: "15", SAFEGUARDING_HIGH_UNASSIGNED_MINUTES: "60", SAFEGUARDING_OUTSTANDING_MINUTES: "1440" };

for (const failure of [429, 500, 502, 503, 504, "network", "transport", "invalid"] as const) test(`R35 initial ${failure} recovery publishes one eligibility revision without a historical notification`, async () => {
  const f = fixture();
  f.response(async () => { if (failure === "invalid") return { ...base, attention: "impossible" }; throw typeof failure === "number" ? new MessagingClientError(failure, 1000) : new Error(failure); });
  await f.start(); assert.equal(f.controller.getSnapshot().access, "temporary"); assert.equal(f.controller.getSnapshot().reminderRevision, 0);
  f.response(async () => ({ ...base, attention: "1", highUnassigned: "1" })); await f.advance(1000);
  assert.equal(f.controller.getSnapshot().reminderRevision, 1); assert.equal(f.controller.getSnapshot().notification, null); assert.equal(f.claims.length, 0);
  f.controller.invalidate(); await f.advance(); assert.equal(f.controller.getSnapshot().reminderRevision, 1);
  f.controller.stop(); assert.equal(f.timers.size, 0); assert.equal(f.controller.diagnostics().request, 0);
});

test("R35 exhausted initial retries retain recovery evidence through manual budget reset and same-owner suspension", async () => {
  const f = fixture(); f.response(async () => { throw new MessagingClientError(429, 5000); });
  await f.start(); await f.advance(5000); await f.advance(5000); assert.equal(f.calls(), 3); assert.equal(f.timers.size, 0);
  f.controller.suspend(); f.controller.recover(); f.controller.refresh();
  await f.advance(100); assert.equal(f.calls(), 3); f.response(async () => base);
  await f.advance(4900); assert.equal(f.calls(), 4); assert.equal(f.controller.getSnapshot().reminderRevision, 1);
  assert.equal(f.controller.getSnapshot().notification, null); f.controller.stop(); assert.equal(f.timers.size, 0);
});

for (const status of [401, 403, 404]) test(`R35 ${status} is denied rather than initial temporary recovery`, async () => {
  const f = fixture(); f.response(async () => { throw new MessagingClientError(status); }); await f.start();
  f.controller.recover(); f.controller.refresh(); f.controller.invalidate(); await f.advance(60000);
  assert.equal(f.calls(), 1); assert.equal(f.controller.getSnapshot().access, "denied"); assert.equal(f.timers.size, 0);
  f.controller.stop(); f.response(async () => base); await f.start();
  assert.equal(f.controller.getSnapshot().reminderRevision, 0); assert.equal(f.controller.getSnapshot().notification, null); f.controller.stop();
});

test("R35 stopped owner cannot publish a late recovery or carry its requirement to a replacement", async () => {
  const f = fixture(); f.response(async () => { throw new MessagingClientError(503); }); await f.start();
  let complete!: (value: unknown) => void; f.response(() => new Promise(resolve => { complete = resolve; })); await f.advance(1000);
  f.controller.stop(); f.response(async () => base); await f.start();
  complete({ ...base, attention: "1", highUnassigned: "1", outstanding: "999" }); await flush();
  assert.equal(f.controller.getSnapshot().summary?.outstanding, "35"); assert.equal(f.controller.getSnapshot().reminderRevision, 0);
  assert.equal(f.controller.getSnapshot().notification, null); f.controller.stop(); assert.equal(f.timers.size, 0);
});

test("reminders default disabled and enabling requires explicit bounded whole-minute settings", () => {
  assert.deepEqual(readSafeguardingReminderConfig({}), { enabled: false });
  assert.deepEqual(readSafeguardingReminderConfig({ ...enabled, SAFEGUARDING_REMINDERS_ENABLED: "false" }), { enabled: false });
  assert.deepEqual(readSafeguardingReminderConfig(enabled), { enabled: true, urgentMinutes: 15, highMinutes: 60, outstandingMinutes: 1440 });
  for (const value of [undefined, "", "0", "-1", "1.5", "Infinity", " 15", "525601", "secret-value"]) {
    assert.throws(() => readSafeguardingReminderConfig({ ...enabled, SAFEGUARDING_HIGH_UNASSIGNED_MINUTES: value }), error => error instanceof SafeguardingReminderConfigError && !error.message.includes("secret-value"));
  }
  assert.throws(() => readSafeguardingReminderConfig({ SAFEGUARDING_REMINDERS_ENABLED: "yes" }), SafeguardingReminderConfigError);
  assert.equal(safeguardingReminderSettings(() => readSafeguardingReminderConfig({ SAFEGUARDING_REMINDERS_ENABLED: "true" })).status, "unavailable");
});

test("summary validation rejects extra protected metadata, impossible counts and invalid deadlines", () => {
  assert(isSafeguardingAlertSummary(base));
  for (const patch of [{ caseId: "hidden" }, { outstanding: "-1" }, { attention: "36" }, { change: "not-opaque" }, { asOf: "invalid" }, { nextReminderAt: base.asOf }, { reminderStatus: "disabled", attention: "1" }, { unassigned: "0", highUnassigned: "1" }]) assert(!isSafeguardingAlertSummary({ ...base, ...patch }));
  assert(isSafeguardingAlertSummary({ ...base, asOf: "2026-12-20T13:00:00+01:00", nextReminderAt: "2026-12-20T12:01:00Z" }));
});

test("reminder filters require the protected view and preserve validated navigation context", () => {
  const query = validateModerationQueue({ view: "safeguarding", reminder: "high_unassigned", assignment: "mine", sort: "oldest" });
  const search = new URLSearchParams(moderationQueryString(query)); assert.equal(search.get("reminder"), "high_unassigned"); assert.equal(search.get("assignment"), "mine");
  for (const value of [{ reminder: "attention" }, { view: "safeguarding", reminder: "unknown" }, { view: "safeguarding", reminder: ["attention", "attention"] }]) assert.throws(() => validateModerationQueue(value));
});

test("resolution clears a live alert and reopening permits fresh awareness without a historical replay", async () => {
  const f = fixture(); await f.start(); f.response(async () => ({ ...base, change: "b".repeat(32) })); f.controller.invalidate(); await f.advance(); assert(f.controller.getSnapshot().notification);
  f.response(async () => ({ ...base, outstanding: "0", urgent: "0", unassigned: "0", change: "c".repeat(32) })); f.controller.invalidate(); await f.advance(); assert.equal(f.controller.getSnapshot().notification, null);
  f.response(async () => ({ ...base, change: "d".repeat(32) })); f.controller.invalidate(); await f.advance(); assert(f.controller.getSnapshot().notification); assert.equal(f.claims.length, 2); f.controller.stop();
});

test("baseline is silent; protected changes with unchanged totals generate accurate generic awareness once", async () => {
  const f = fixture(); await f.start(); assert.equal(f.claims.length, 0);
  f.response(async () => ({ ...base, urgent: "0", change: "b".repeat(32) }));
  for (let i = 0; i < 50; i++) f.controller.invalidate(); assert.equal(f.timers.size, 1);
  await f.advance(); assert.equal(f.calls(), 2); assert.equal(f.claims.length, 1);
  assert.match(f.claims[0], /^safeguarding:[a-f0-9]{32}$/, "Cross-tab claims must contain no protected counts");
  assert.equal(f.controller.getSnapshot().notification?.text, "Safeguarding investigations have changed.");
  f.controller.dismiss(); for (let i = 0; i < 10; i++) f.controller.invalidate(); await f.advance();
  assert.equal(f.controller.getSnapshot().notification, null); assert.equal(f.claims.length, 1);
  f.controller.stop(); assert.equal(f.timers.size, 0);
});

test("one server-relative deadline reconciles without input or wall-clock dependence", async () => {
  const f = fixture(); f.response(async () => ({ ...base, urgent: "0", nextReminderAt: "2026-12-20T12:00:10Z" })); await f.start();
  assert.equal(f.timers.size, 1); await f.advance(9999); assert.equal(f.calls(), 1);
  f.response(async () => ({ ...base, urgent: "0", attention: "1", longRunning: "1" })); await f.advance(1);
  assert.equal(f.calls(), 2); assert.equal(f.controller.getSnapshot().summary?.attention, "1"); assert.equal(f.timers.size, 0);
  assert.match(f.controller.getSnapshot().notification!.text, /case-age reminder/); f.controller.stop();
});

test("same already-attempted deadline cannot produce an immediate reconciliation loop", async () => {
  const f = fixture(); f.response(async () => ({ ...base, nextReminderAt: "2026-12-20T12:00:00.001Z" })); await f.start(); await f.advance(1000);
  assert.equal(f.calls(), 2); assert.equal(f.timers.size, 0); await f.advance(60000); assert.equal(f.calls(), 2); f.controller.stop();
});

test("deadline during an active request creates one follow-up without any further hint", async () => {
  const f = fixture(); f.response(async () => ({ ...base, nextReminderAt: "2026-12-20T12:00:02Z" })); await f.start();
  let resolve!: (value: unknown) => void; f.response(() => new Promise(yes => { resolve = yes; }));
  f.controller.invalidate(); await f.advance();
  await f.advance(2000); assert.equal(f.calls(), 2);
  resolve(base); await flush(); f.response(async () => base); await f.advance(); assert.equal(f.calls(), 3);
  assert(f.timers.size <= 1); f.controller.stop();
});

test("429 respects cooldown across deadlines and invalidations, then automatic retries stop after two", async () => {
  const f = fixture(); f.response(async () => { throw new MessagingClientError(429, 5000); }); await f.start();
  for (let i = 0; i < 20; i++) f.controller.invalidate(); await f.advance(4999); assert.equal(f.calls(), 1);
  await f.advance(1); assert.equal(f.calls(), 2); await f.advance(5000); assert.equal(f.calls(), 3);
  assert.equal(f.timers.size, 0); assert.equal(f.controller.getSnapshot().summary, null); assert.equal(f.controller.getSnapshot().access, "temporary");
  f.response(async () => base); f.controller.refresh(); await f.advance(100); assert.equal(f.calls(), 3);
  await f.advance(4899); assert.equal(f.calls(), 3); await f.advance(1); assert.equal(f.calls(), 4);
  assert.equal(f.controller.getSnapshot().access, "ready"); f.controller.stop();
});

for (const kind of ["suspend", "stop", "reset"] as const) test(`ignored cancellation cannot restore protected counts after ${kind}`, async () => {
  const f = fixture(); let resolve!: (value: unknown) => void; f.response(() => new Promise(yes => { resolve = yes; })); await f.start();
  if (kind === "reset") { f.controller.invalidate(true); f.response(async () => ({ ...base, outstanding: "2", unassigned: "2" })); await f.advance(); }
  else f.controller[kind]();
  resolve({ ...base, outstanding: "999", change: "f".repeat(32) }); await flush();
  assert.notEqual(f.controller.getSnapshot().summary?.outstanding, "999"); assert.equal(f.controller.getSnapshot().notification, null); f.controller.stop(); assert.equal(f.timers.size, 0);
});

test("dismissal retires in-flight presentation and denied access cannot be restored by an older response", async () => {
  const f = fixture(); await f.start(); let resolve!: (value: unknown) => void;
  f.response(() => new Promise(yes => { resolve = yes; })); f.controller.invalidate(); await f.advance(); f.controller.dismiss();
  resolve({ ...base, change: "c".repeat(32) }); await flush(); assert.equal(f.controller.getSnapshot().notification, null);
  f.response(async () => { throw new MessagingClientError(403); }); f.controller.invalidate(true); await f.advance();
  assert.equal(f.controller.getSnapshot().access, "denied"); assert.equal(f.controller.getSnapshot().summary, null); assert.equal(f.timers.size, 0); f.controller.stop();
});

test("summary API shares owner headers, no-store, abort handling and strict projections", async () => {
  let path = "", headers: Headers | null = null;
  const api = createSafeguardingSummaryApi({ userId: "owner", sessionId: "session" }, async (input, init) => { path = String(input); headers = new Headers(init?.headers); assert.equal(init?.cache, "no-store"); return Response.json({ ok: true, summary: base }); });
  assert.deepEqual(await api(new AbortController().signal, "fictional-room"), base); assert(path.includes("roomId=fictional-room")); assert(headers);
  const invalid = createSafeguardingSummaryApi({ userId: "owner", sessionId: "session" }, async () => Response.json({ ok: true, summary: { ...base, notes: "hidden" } }));
  await assert.rejects(invalid(new AbortController().signal), MessagingClientError);
});

test("CHAT-R33 withdraws an obsolete urgent alert inside the presentation throttle", async () => {
  const f = fixture(); f.response(async () => ({ ...base, urgent: "0" })); await f.start();
  f.response(async () => ({ ...base, urgent: "1", change: "b".repeat(32) })); f.controller.invalidate(); await f.advance();
  assert.equal(f.controller.getSnapshot().notification?.text, "Urgent safeguarding investigations require attention.");
  f.response(async () => ({ ...base, outstanding: "34", urgent: "0", change: "c".repeat(32) })); f.controller.invalidate(); await f.advance(500);
  assert.equal(f.controller.getSnapshot().summary?.urgent, "0");
  assert.equal(f.controller.getSnapshot().notification, null); f.controller.stop();
});

test("CHAT-R34 final 429 cooldown survives exhausted retries and immediate manual refresh", async () => {
  const f = fixture(); f.response(async () => { throw new MessagingClientError(429, 5000); }); await f.start();
  await f.advance(5000); await f.advance(5000); assert.equal(f.calls(), 3); assert.equal(f.timers.size, 0);
  f.response(async () => base); f.controller.refresh(); await f.advance(100);
  assert.equal(f.calls(), 3, "Manual refresh must retain the final Retry-After deadline");
  await f.advance(4899); assert.equal(f.calls(), 3); await f.advance(1);
  assert.equal(f.calls(), 4); assert.equal(f.controller.getSnapshot().access, "ready"); f.controller.stop(); assert.equal(f.timers.size, 0);
});

test("R32 eligibility revision ignores asOf-only refreshes and consumes deadlines even when totals stay equal", async () => {
  const f = fixture(); f.response(async () => ({ ...base, attention: "1", highUnassigned: "1", nextReminderAt: "2026-12-20T12:00:01Z" })); await f.start();
  assert.equal(f.controller.getSnapshot().reminderRevision, 0);
  f.response(async () => ({ ...base, attention: "1", highUnassigned: "1", asOf: "2026-12-20T12:00:00.100Z", nextReminderAt: "2026-12-20T12:00:01Z" }));
  f.controller.invalidate(); await f.advance(); assert.equal(f.controller.getSnapshot().reminderRevision, 0);
  f.response(async () => ({ ...base, attention: "1", highUnassigned: "1", nextReminderAt: null })); await f.advance(1000);
  assert.equal(f.controller.getSnapshot().reminderRevision, 1, "A consumed deadline cannot rely on changes to aggregate counts");
  f.controller.invalidate(); await f.advance(); assert.equal(f.controller.getSnapshot().reminderRevision, 1);
  f.response(async () => ({ ...base, attention: "1", longRunning: "1" })); f.controller.invalidate(); await f.advance();
  assert.equal(f.controller.getSnapshot().reminderRevision, 2, "Category changes matter even at the same distinct total"); f.controller.stop();
});

for (const [kind, patch, valid] of [
  ["urgent", { urgent: "0" }, false], ["urgent", { urgent: "1" }, true],
  ["reminder", { attention: "0" }, false], ["reminder", { attention: "1" }, true],
  ["reminder", { reminderStatus: "disabled", attention: "0" }, false],
  ["reminder", { reminderStatus: "unavailable", attention: "0" }, false],
  ["activity", { outstanding: "0" }, false], ["activity", { outstanding: "1" }, true],
] as const) test(`R33 typed ${kind} validity with ${JSON.stringify(patch)} is ${valid}`, () => {
  // Deliberately misleading text proves semantics never depend on translations.
  assert.equal(safeguardingNotificationApplies({ id: "opaque", kind, text: "Unrelated translated wording" }, { ...base, ...patch }), valid);
});

for (const status of ["disabled", "unavailable", "enabled"] as const) test(`R33 withdraws reminder notification when its condition ends (${status})`, async () => {
  const f = fixture(); f.response(async () => ({ ...base, urgent: "0" })); await f.start();
  f.response(async () => ({ ...base, urgent: "0", attention: "1", highUnassigned: "1" })); f.controller.invalidate(); await f.advance();
  assert.equal(f.controller.getSnapshot().notification?.kind, "reminder");
  f.response(async () => ({ ...base, urgent: "0", reminderStatus: status })); f.controller.invalidate(); await f.advance(500);
  assert.equal(f.controller.getSnapshot().notification, null); f.controller.stop();
});

test("R33 retains a valid notification without another claim and honours dismissal through late reads", async () => {
  const f = fixture(); await f.start(); f.response(async () => ({ ...base, change: "b".repeat(32) })); f.controller.invalidate(); await f.advance();
  const notification = f.controller.getSnapshot().notification; assert.equal(notification?.kind, "urgent");
  f.controller.invalidate(); await f.advance(); assert.equal(f.controller.getSnapshot().notification, notification); assert.equal(f.claims.length, 1);
  let resolve!: (value: unknown) => void; f.response(() => new Promise(yes => { resolve = yes; })); f.controller.invalidate(); await f.advance(11000); f.controller.dismiss();
  resolve({ ...base, change: "c".repeat(32) }); await flush(); assert.equal(f.controller.getSnapshot().notification, null); assert.equal(f.claims.length, 1); f.controller.stop();
});

for (const recovery of ["invalidate", "recover", "suspend", "security", "manual"] as const) test(`R34 ${recovery} signals cannot bypass an exhausted cooldown`, async () => {
  const f = fixture(); f.response(async () => { throw new MessagingClientError(429, 5000); }); await f.start(); await f.advance(5000); await f.advance(5000);
  f.response(async () => base);
  for (let i = 0; i < 20; i++) {
    if (recovery === "manual") f.controller.refresh();
    else if (recovery === "suspend") { f.controller.suspend(); f.controller.recover(); }
    else if (recovery === "security") f.controller.invalidate(true);
    else f.controller[recovery]();
  }
  await f.advance(4999); assert.equal(f.calls(), 3); assert.equal(f.timers.size, 1);
  await f.advance(1); assert.equal(f.calls(), 4); assert.equal(f.controller.getSnapshot().access, "ready"); assert.equal(f.timers.size, 0); f.controller.stop();
});

test("R34 varying retry delays extend the final deadline without resets from ordinary hints", async () => {
  const f = fixture(); const delays = [1000, 3000, 7000]; let attempt = 0;
  f.response(async () => { throw new MessagingClientError(429, delays[attempt++]); }); await f.start(); await f.advance(1000); await f.advance(3000);
  f.response(async () => base); f.controller.refresh(); f.controller.invalidate();
  await f.advance(6999); assert.equal(f.calls(), 3); await f.advance(1); assert.equal(f.calls(), 4); assert.equal(f.controller.diagnostics().failures, 0); f.controller.stop();
});

for (const delay of [NaN, Infinity, -10, 0]) test(`R34 invalid retry value ${String(delay)} uses the minimum safe cooldown`, async () => {
  const f = fixture(); f.response(async () => { throw new MessagingClientError(429, delay); }); await f.start();
  f.response(async () => base); f.controller.refresh(); await f.advance(999); assert.equal(f.calls(), 1); await f.advance(1); assert.equal(f.calls(), 2); f.controller.stop();
});

test("R34 an obsolete cancelled timer cannot revive a stopped or replaced owner", async () => {
  const f = fixture(); f.response(async () => { throw new MessagingClientError(429, 5000); }); await f.start();
  const obsolete = [...f.timers.values()][0].work; f.controller.stop(); obsolete(); await f.advance(5000); assert.equal(f.calls(), 1); assert.equal(f.timers.size, 0);
  f.response(async () => base); f.controller.start(); f.controller.recover(); obsolete(); await f.advance();
  assert.equal(f.calls(), 2); assert.equal(f.controller.getSnapshot().access, "ready"); f.controller.stop();
});

test("combined deadline, 429 and urgent withdrawal preserve eligibility reconciliation through manual cooldown recovery", async () => {
  const f = fixture(); f.response(async () => ({ ...base, urgent: "0" })); await f.start();
  f.response(async () => ({ ...base, urgent: "1", change: "b".repeat(32), nextReminderAt: "2026-12-20T12:00:01Z" })); f.controller.invalidate(); await f.advance();
  assert.equal(f.controller.getSnapshot().notification?.kind, "urgent");
  f.response(async () => { throw new MessagingClientError(429, 5000); }); await f.advance(1000); const calls = f.calls();
  f.controller.refresh(); await f.advance(100); assert.equal(f.calls(), calls);
  f.response(async () => ({ ...base, urgent: "0", outstanding: "34", highUnassigned: "1", attention: "1", change: "c".repeat(32) }));
  await f.advance(4900); assert.equal(f.calls(), calls + 1); assert.notEqual(f.controller.getSnapshot().notification?.kind, "urgent");
  assert(f.controller.getSnapshot().reminderRevision >= 2); assert.equal(f.timers.size, 0); f.controller.stop();
});

test("R33 urgency upgrades remain eligible while positive urgency changes retain the existing valid card", async () => {
  const f = fixture(); f.response(async () => ({ ...base, urgent: "0" })); await f.start();
  f.response(async () => ({ ...base, urgent: "0", change: "b".repeat(32) })); f.controller.invalidate(); await f.advance(); assert.equal(f.controller.getSnapshot().notification?.kind, "activity");
  f.response(async () => ({ ...base, urgent: "2", change: "c".repeat(32) })); f.controller.invalidate(); await f.advance(); const urgent = f.controller.getSnapshot().notification; assert.equal(urgent?.kind, "urgent");
  f.response(async () => ({ ...base, urgent: "1", change: "d".repeat(32) })); f.controller.invalidate(); await f.advance(); assert.equal(f.controller.getSnapshot().notification, urgent);
  f.response(async () => ({ ...base, urgent: "0", change: "e".repeat(32) })); f.controller.invalidate(); await f.advance(); assert.equal(f.controller.getSnapshot().notification, null);
  f.response(async () => ({ ...base, urgent: "1", change: "f".repeat(32) })); f.controller.invalidate(); await f.advance(10000); assert.equal(f.controller.getSnapshot().notification?.kind, "urgent");
  assert.equal(f.claims.length, 3); f.controller.stop();
});

test("R34 a deadline-triggered exhausted cooldown remains effective at intermediate manual timestamps", async () => {
  const f = fixture(); f.response(async () => ({ ...base, nextReminderAt: "2026-12-20T12:00:01Z" })); await f.start();
  f.response(async () => { throw new MessagingClientError(429, 5000); }); await f.advance(1000); await f.advance(5000); await f.advance(5000); assert.equal(f.calls(), 4);
  f.response(async () => base); f.controller.refresh(); f.controller.recover(); f.controller.invalidate();
  await f.advance(100); assert.equal(f.calls(), 4); await f.advance(4899); assert.equal(f.calls(), 4); await f.advance(1); assert.equal(f.calls(), 5); f.controller.stop();
});
