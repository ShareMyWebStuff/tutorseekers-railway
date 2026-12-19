import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { Page } from "playwright-core";
import type { RoomUnreadSummary } from "../../shared/chat-room-unread.js";
import type { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { untilTutor } from "./chat-tutor-browser-fixture.js";

/** Real membership triggers -> listener/server -> existing authenticated
 * socket -> delayed real HTTP -> rendered navigation, under continuous input. */
export async function unreadReconciliationCorrections(h: {
  f: Awaited<ReturnType<typeof liveRoomBrowserFixture>>; page: Page;
  dashboard(page: Page): Promise<void>;
  summary(): Promise<RoomUnreadSummary>;
}) {
  const { f, page } = h;
  const target = await f.repository.createPlatformRoom(f.members.admin.actor, { name: "Fictional continuous unread corrections", status: "active", visibility: "public", audience: "adults" });
  for (const key of ["student", "tutor", "guardian"] as const) await f.repository.joinRoom(f.members[key].actor, { roomId: target.id });
  await h.dashboard(page);
  const baseline = BigInt((await h.summary()).total);
  const badge = page.locator("a[data-chat-unread-count]:visible").first();
  await untilTutor(async () => await badge.getAttribute("data-chat-unread-count") === baseline.toString(), "The continuous browser fixture did not establish its initial count.");
  const required: { version: number; at: number; delivered?: number }[] = [];
  const membershipTimes: number[] = [];
  let accepted = 0, unavailable = 0, updates = 0, last = 0;
  const started = performance.now(), duration = 10_000, interval = 100;
  await page.route("**/api/chat-rooms/unread?*", async route => {
    const response = await route.fetch();
    await new Promise<void>(resolve => setTimeout(resolve, 150));
    await route.fulfill({ response });
  });
  // The dashboard's unparameterised summary uses the same latency budget.
  await page.route("**/api/chat-rooms/unread", async route => {
    const response = await route.fetch();
    await new Promise<void>(resolve => setTimeout(resolve, 150));
    await route.fulfill({ response });
  });
  const sample = async () => {
    const raw = await badge.getAttribute("data-chat-unread-count"), now = performance.now();
    if (raw === null || raw === "") { unavailable++; return; }
    const version = Number(BigInt(raw) - baseline);
    assert(version >= last && version <= accepted, "An old response rewound the current authorised browser count.");
    if (version > last) { last = version; updates++; }
    for (const entry of required) if (entry.version <= version && entry.delivered === undefined) entry.delivered = now;
  };
  try {
    for (let index = 0; performance.now() - started < duration; index++) {
      const member = await f.member(target.id, "guardian"); assert(member);
      if (member.membershipStatus === "active") await f.repository.leaveRoom(f.members.guardian.actor, { roomId: target.id, expectedGeneration: member.membershipGeneration, expectedVersion: member.version });
      else await f.repository.joinRoom(f.members.guardian.actor, { roomId: target.id, expectedGeneration: member.membershipGeneration });
      membershipTimes.push(performance.now());
      await f.send(target.id, `A continuous browser contribution ${index + 1}.`);
      accepted++; required.push({ version: accepted, at: performance.now() });
      await sample();
      const delay = started + (index + 1) * interval - performance.now();
      if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay));
    }
    const cutoff = performance.now(); await sample();
    const during = required.filter(entry => entry.delivered !== undefined && entry.delivered <= cutoff).length, updatesDuringInput = updates;
    assert(during > 0 && updates > 1, "The real browser reconciled only after membership activity became quiet.");
    assert.equal(unavailable, 0, "Unrelated membership churn concealed this continuously eligible account's count.");
    await untilTutor(async () => { await sample(); return last === accepted; }, "The final browser count was lost after continuous activity.");
    const maximumDelayMs = Math.max(...required.map(entry => entry.delivered! - entry.at));
    assert(maximumDelayMs < 1_000, `Continuous browser delivery exceeded the controlled one-second target: ${maximumDelayMs}ms.`);
    const intervals = membershipTimes.slice(1).map((at, index) => at - membershipTimes[index]).sort((a, b) => a - b);
    const p95IntervalMs = intervals[Math.ceil(intervals.length * .95) - 1];
    assert(p95IntervalMs < 150, `The browser host did not sustain membership input faster than the held response: p95 ${p95IntervalMs}ms.`);
    const report = { durationMs: cutoff - started, targetInputIntervalMs: interval, actualInputIntervalsMs: { minimum: intervals[0], median: intervals[Math.ceil(intervals.length * .5) - 1], p95: p95IntervalMs, maximum: intervals.at(-1) }, responseDelayMs: 150, acceptedMembershipChanges: accepted, acceptedMessages: accepted, successfulUpdatesDuringInput: updatesDuringInput, requiredUpdatesDuringInput: during, requiredUpdatesTotal: accepted, starvedEligibleViewers: 0, unavailableSamples: unavailable, firstFreshUpdateMs: required[0].delivered! - started, maximumRequiredUpdateDelayMs: maximumDelayMs, finalSettlingMs: performance.now() - cutoff };
    await page.unrouteAll({ behavior: "wait" });
    const member = await f.member(target.id); assert(member);
    await f.repository.advanceRead(f.members.student.actor, { roomId: target.id, expectedGeneration: member.membershipGeneration, sequence: (await f.messages(target.id)).at(-1)!.messageSequence });
    await untilTutor(async () => await badge.getAttribute("data-chat-unread-count") === baseline.toString(), "Fixture cursor cleanup did not converge.");
    return report;
  } finally { await page.unrouteAll({ behavior: "wait" }); }
}
