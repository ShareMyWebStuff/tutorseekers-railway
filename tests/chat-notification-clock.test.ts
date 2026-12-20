import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotificationServerClock } from "../src/lib/chat-rooms/client/notification-clock";
import { createGroupNotificationPresentation, type NotificationPresentationClock } from "../src/lib/chat-rooms/client/notification-presentation";

test("server authority includes full response transit rather than trusting receipt wall time", () => {
  let elapsed = 100;
  const clock = createNotificationServerClock(() => elapsed), start = clock.requestStarted();
  const timestamp = "2026-12-19T12:00:00.000Z";
  elapsed += 2500; assert(clock.sample(timestamp, start));
  assert.equal(clock.now(), Date.parse(timestamp) + 2500);
  elapsed += 300; assert.equal(clock.now(), Date.parse(timestamp) + 2800);
});
test("a delayed preferences response cannot let a paused notification outlive room expiry", () => {
  let elapsed = 0;
  const authority = createNotificationServerClock(() => elapsed), start = authority.requestStarted(), issuedAt = Date.parse("2026-12-19T12:00:00.000Z");
  elapsed = 2000; authority.sample(new Date(issuedAt).toISOString(), start);
  let serial = 0; const timers = new Map<number, { at: number; fn(): void }>();
  const time: NotificationPresentationClock = { now: () => elapsed, setTimeout(fn, delay) { const id = ++serial; timers.set(id, { at: elapsed + delay, fn }); return id; }, clearTimeout(id) { timers.delete(id as number); } };
  const view = createGroupNotificationPresentation({ clock: time });
  assert(view.receive({ version: 1, roomId: "11111111-1111-4111-8111-111111111111", messageId: "22222222-2222-4222-8222-222222222222", sequence: "1", roomName: "Expiring room", sound: false, issuedAt, expiresAt: issuedAt + 6000, authorityExpiresAt: issuedAt + 3000 }, authority.now()!));
  view.pause(view.getSnapshot()[0].id);
  assert.equal([...timers.values()][0].at, 3000);
  elapsed = 3000; for (const [id, timer] of timers) if (timer.at <= elapsed) { timers.delete(id); timer.fn(); }
  assert.equal(view.getSnapshot().length, 0); assert.equal(timers.size, 0); view.dispose();
});
test("incorrect or subsequently changed client wall clocks cannot extend server authority", t => {
  let elapsed = 50;
  const clock = createNotificationServerClock(() => elapsed), start = clock.requestStarted();
  t.mock.method(Date, "now", () => -8000000000000);
  elapsed += 100; clock.sample("2026-12-19T12:00:00.000Z", start); const before = clock.now()!;
  t.mock.method(Date, "now", () => 8000000000000);
  elapsed += 4000; assert.equal(clock.now(), before + 4000);
});
test("uninitialised and invalid timing samples cannot manufacture an authority baseline", () => {
  const clock = createNotificationServerClock(() => 100); assert.equal(clock.now(), null); assert(!clock.sample("invalid", 0)); assert(!clock.sample("2026-12-19T12:00:00.000Z", 200)); assert.equal(clock.now(), null);
});
