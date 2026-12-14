import assert from "node:assert/strict";
import { test } from "node:test";
import { getRetryDelayMs, parseRetryAfterMs } from "../src/lib/realtime/retry.js";

test("realtime retry backoff grows exponentially with bounded jitter and a 30 second nominal cap", () => {
  const nominal = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  nominal.forEach((delay, index) => {
    assert.equal(getRetryDelayMs(index + 1, () => 0), delay / 2);
    assert.equal(getRetryDelayMs(index + 1, () => 1), delay);
    assert(getRetryDelayMs(index + 1, () => 0.37) >= delay / 2);
    assert(getRetryDelayMs(index + 1, () => 0.37) <= delay);
  });
  assert.equal(getRetryDelayMs(10_000, () => 1), 30_000);
});

test("realtime retry jitter sanitizes out-of-range and malformed random samples", () => {
  assert.equal(getRetryDelayMs(1, () => -100), 500);
  assert.equal(getRetryDelayMs(1, () => 100), 1_000);
  assert.equal(getRetryDelayMs(1, () => NaN), 750);
  assert.equal(getRetryDelayMs(1, () => Infinity), 750);
});

test("Retry-After supports delay and HTTP-date values without accepting negative or malformed delays", () => {
  const now = 1_800_000_000_000;
  assert.equal(parseRetryAfterMs("12", now), 12_000);
  assert.equal(parseRetryAfterMs(" 2 ", now), 2_000);
  assert.equal(parseRetryAfterMs(new Date(now + 5_000).toUTCString(), now), 5_000);
  assert(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now) >= 1_000);
  for (const value of [null, "", "-1", "1.5", "invalid", "9999999999999999999999999999999999999"]) {
    assert.equal(parseRetryAfterMs(value, now), 60_000);
  }
});
