import assert from "node:assert/strict";
import { test } from "node:test";
import { isSafeguardingAlertSummary, type SafeguardingAlertSummary } from "../shared/chat-safeguarding-alerts";
import { readSafeguardingReminderConfig, safeguardingReminderSettings, SafeguardingReminderConfigError } from "../src/lib/chat-rooms/safeguarding-reminders";
import { createSafeguardingController, type SafeguardingClock } from "../src/lib/chat-rooms/client/safeguarding-controller";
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
  f.response(async () => base); f.controller.refresh(); await f.advance(5000); assert.equal(f.controller.getSnapshot().access, "ready"); f.controller.stop();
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
