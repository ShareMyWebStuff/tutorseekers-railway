import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { verifyPerformanceHeldEmailBoundary } from "../benchmarks/performance/notification-scenario.js";
import { createPerformanceEmailProvider } from "../benchmarks/performance/notification-load.js";
import { createEmailProcessor } from "../shared/server/email-processor.js";
import type { createEmailOutboxStore, EmailJob } from "../shared/server/email-outbox.js";
import { DEFAULT_EMAIL_POLICY, type EmailNotificationPolicy } from "../shared/server/email-config.js";

test("held one-job email owners settle unrelated work before the exact idle-transaction guard", async () => {
  const now = Date.now(), queued: EmailJob[] = Array.from({ length: 1000 }, () => ({ id: randomUUID(), recipientUserId: randomUUID(), preferenceGeneration: "1", attemptCount: 0, leaseToken: randomUUID(), expiresAt: new Date(now + 3600000) }));
  const provider = createPerformanceEmailProvider({ outcomes: ["temporary", "rate_limit", "permanent", "timeout"] });
  const store = { async claim(_now: number, policy: EmailNotificationPolicy) { return queued.splice(0, policy.batchSize); },
    async authorize() { return { kind: "ready", email: "synthetic@example.test", count: 1 }; },
    async prepare(job: EmailJob) { return { ...job, attemptCount: 1 }; }, async finish() { return true; }, async maintain() {},
    async statistics() { return { pending: queued.length, oldestAgeSeconds: 0, uncertain: 0, cancelledRead: 0, cancelledPreference: 0, countsCap: 10000, pendingCapped: false, uncertainCapped: false }; },
  } as unknown as ReturnType<typeof createEmailOutboxStore>;
  const workers = Array.from({ length: 2 }, () => createEmailProcessor({ store, provider: provider.provider, now: () => now, random: () => 0,
    policy: { ...DEFAULT_EMAIL_POLICY, batchSize: 1, concurrency: 1 }, addressHashKey: Buffer.alloc(32, 1).toString("base64url"), from: "Synthetic <capture@example.test>", baseUrl: "http://127.0.0.1:3100" }));
  const hold = provider.holdNext(), waves = workers.map(worker => worker.runOnce()); let probes = 0;
  try {
    const result = await verifyPerformanceHeldEmailBoundary({ emailActive: () => provider.diagnostics().active, pushAccepted: () => 1,
      owners: () => ({ email: workers.map(worker => worker.diagnostics), push: [{ running: false, inFlight: 0 }] }),
      async idleTransactions() { probes++; assert.equal(workers.filter(worker => worker.diagnostics.running).length, 1); assert.equal(provider.diagnostics().active, 1); return 0; } });
    assert.equal(result.idleTransactions, 0); assert.equal(probes, 1); assert.equal(queued.length, 998);
    assert.equal(provider.diagnostics().physicalRequests, 2, "Unrelated email owners must finish after one job instead of entering the planned timeout during the held boundary.");
    assert.equal(provider.diagnostics().accepted, 0);
  } finally { hold.release(); await Promise.allSettled(waves); await Promise.all(workers.map(worker => worker.stop())); provider.close(); }
  assert.equal(provider.diagnostics().active, 0);
});

test("transient transactions from busy unrelated owners are not sampled as held-provider leakage", async () => {
  let busy = true, probes = 0, observedBusy = false;
  const result = await verifyPerformanceHeldEmailBoundary({ emailActive: () => 1, pushAccepted: () => 1,
    owners() { if (busy && !observedBusy) { observedBusy = true; setImmediate(() => { busy = false; }); } return { email: [{ running: true, inFlight: 1 }, { running: busy, inFlight: busy ? 1 : 0 }], push: [{ running: busy, inFlight: busy ? 1 : 0 }] }; },
    async idleTransactions() { probes++; return busy ? 1 : 0; } });
  assert.equal(observedBusy, true); assert.equal(probes, 1); assert.equal(result.otherOwnersQuiescent, true); assert.equal(result.idleTransactions, 0);
});

test("a quiescent boundary still rejects any real idle transaction and cancellation prevents inspection", async () => {
  const state = () => ({ email: [{ running: true, inFlight: 1 }, { running: false, inFlight: 0 }], push: [{ running: false, inFlight: 0 }] });
  await assert.rejects(verifyPerformanceHeldEmailBoundary({ owners: state, emailActive: () => 1, pushAccepted: () => 1, async idleTransactions() { return 1; } }), error => error instanceof assert.AssertionError && error.actual === 1 && error.expected === 0);
  const controller = new AbortController(); controller.abort(); let probes = 0;
  await assert.rejects(verifyPerformanceHeldEmailBoundary({ owners: state, emailActive: () => 1, pushAccepted: () => 1, signal: controller.signal, async idleTransactions() { probes++; return 0; } }), { name: "AbortError" });
  assert.equal(probes, 0);
});

test("a hold ending or unrelated owner resuming during the SQL inspection cannot certify the boundary", async () => {
  for (const change of ["hold-ended", "owner-resumed"] as const) {
    let active = 1, otherRunning = false, probes = 0;
    await assert.rejects(verifyPerformanceHeldEmailBoundary({ emailActive: () => active, pushAccepted: () => 1,
      owners: () => ({ email: [{ running: true, inFlight: 1 }, { running: otherRunning, inFlight: otherRunning ? 1 : 0 }], push: [{ running: false, inFlight: 0 }] }),
      async idleTransactions() { probes++; if (change === "hold-ended") active = 0; else otherRunning = true; await Promise.resolve(); return 0; },
    }), error => error instanceof assert.AssertionError && error.message.includes("ended during the transaction inspection"));
    assert.equal(probes, 1);
  }
});
