import { test } from "node:test";
import assert from "node:assert/strict";
import { navigationStages, navigationSummary, type Trace } from "../benchmarks/performance/group-navigation";

const target: Trace = {
  label: "userSwitch",
  matched: true,
  failed: false,
  active: 1,
  sockets: 1,
  driver: 805,
  counts: { subscribe: 1 },
  calls: [],
  responses: [],
  dom: 500,
  times: { commit: 110, dom: 111, content: 117, viewport: 134, composer: 209, socket: 302, ack: 510, ready: 790 },
};

test("exact viewport, usable composer, acknowledgement and live status gate complete readiness independently", () => {
  assert.equal(navigationStages(target).complete, 790);
  assert.equal(navigationStages({ ...target, times: { ...target.times, ack: 793 } }).complete, 793);
  assert.equal(navigationStages({ ...target, times: { ...target.times, viewport: 800 } }).complete, 800);
  for (const key of ["ack", "composer", "viewport", "ready"]) {
    const times = { ...target.times };
    delete times[key];
    assert.equal(navigationStages({ ...target, times }).complete, undefined);
  }
  assert.deepEqual(navigationStages({ ...target, matched: false }), {});
});
test("failed attempts and cross-document session reloads remain in accounting without double counting", () => {
  const refused = { kind: "session", at: 41, status: 429, retry: 10 };
  const document = { kind: "document", at: 2, status: 200, retry: 0 };
  const timeout = {
    ...target,
    failed: true,
    counts: { failed: 1, cancelled: 2, unavailable: 1, limited: 1, subscribe: 2 },
    responses: [document, refused, document, refused],
  };
  assert.deepEqual(navigationStages(timeout), {});
  assert.deepEqual(navigationSummary([target, timeout]), {
    attempts: 2,
    failures: 1,
    limits: 2,
    rateLimitedOperations: 1,
    documentRetries: 1,
    unavailable: 1,
    failedRequests: 1,
    cancelled: 2,
    retries: 1,
  });
});

test("invalid readiness clocks cannot yield a passing maximum and a late ACK stays visible", () => {
  for (const ack of [-1, NaN, Infinity]) {
    assert.equal(navigationStages({ ...target, times: { ...target.times, ack } }).complete, undefined);
  }
  const times = { ...target.times, ack: 10_200 };
  assert.equal(navigationStages({ ...target, times }).complete, 10_200);
  assert.equal(navigationStages({ ...target, times, failed: true }).complete, undefined);
});
