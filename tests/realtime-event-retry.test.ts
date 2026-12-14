import assert from "node:assert/strict";
import { test } from "node:test";
import { notificationRetryDelayMs } from "../realtime/src/notifications/retry";

test("database listener backoff grows exponentially, uses equal jitter and respects its configured cap", () => {
  const nominal = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  nominal.forEach((maximum, index) => {
    assert.equal(notificationRetryDelayMs(index + 1, 30_000, () => 0), maximum / 2);
    assert.equal(notificationRetryDelayMs(index + 1, 30_000, () => 1), maximum);
    assert.equal(notificationRetryDelayMs(index + 1, 30_000, () => 0.4), Math.round(maximum * 0.7));
  });
  assert.equal(notificationRetryDelayMs(100_000, 9_000, () => 1), 9_000);
  assert.equal(notificationRetryDelayMs(2, 1_000, () => 1), 1_000);
});

test("database listener jitter sanitizes invalid samples and retry limits are bounded", () => {
  assert.equal(notificationRetryDelayMs(1, 30_000, () => -1), 500);
  assert.equal(notificationRetryDelayMs(1, 30_000, () => 2), 1_000);
  assert.equal(notificationRetryDelayMs(1, 30_000, () => NaN), 750);
  assert.equal(notificationRetryDelayMs(1, 30_000, () => Infinity), 750);
  assert.equal(notificationRetryDelayMs(Infinity, 30_000, () => 1), 30_000);
  assert.equal(notificationRetryDelayMs(-1, 30_000, () => 1), 1_000);
  for (const maximum of [0, 999, 300_001, Infinity, NaN, 1_000.5]) {
    assert.throws(() => notificationRetryDelayMs(1, maximum), /Invalid listener retry limit/);
  }
});
