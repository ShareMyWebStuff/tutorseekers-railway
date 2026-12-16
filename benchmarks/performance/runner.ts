import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { createPerformanceClient, createOwnedBetterAuthPreparer, PerformanceClientError, type PerformanceClient, type PerformanceObservation } from "./client.js";
import { PerformanceMetrics, evaluateLatencyTargets, type MetricName, type PerformanceTargetResult } from "./metrics.js";
import { performanceEventually, verifyPerformanceUnread, verifyPerformanceCommitBatches, runMultiInstanceReliability, runMultiSessionReliability } from "./reliability.js";
import { preparePerformanceBurstNotifications, performanceNotificationQueue, type NotificationQueueSnapshot } from "./notification-load.js";
import type { PerformanceContext, OwnedPerformanceService } from "./context.js";
import type { PerformanceActor, PerformancePair } from "./seed-model.js";
import { conversationAccessSql } from "../../shared/server/messaging-access-sql.js";
import { accountPrivacyVersionHeader, isAccountPrivacyV2 } from "../../shared/account-privacy.js";

const operationNames: Record<PerformanceObservation["operation"], MetricName> = { "auth.http": "auth.http", "auth.prepared": "auth.prepared", "auth.session": "other", "page.messages": "page.messages", ticket: "http.ticket", "socket.connect": "socket.connect", "socket.reconnect": "socket.reconnect", "messages.send": "http.send", "messages.history": "http.history", "messages.list": "http.conversations", "messages.unread": "http.unread", "messages.read": "http.read", "messages.delivery": "http.delivery", "messages.receipts": "http.receipts", "messages.sync": "http.sync", "http.other": "other" };
export function consumePerformanceTypingStart(starts: Map<string, number>, event: Readonly<{ isTyping?: boolean; conversationId?: string; participantId?: string; receivedAt: number }>): number | null {
  if (event.isTyping !== true || !event.conversationId || !event.participantId) return null;
  const key = `${event.conversationId}:${event.participantId}`, since = starts.get(key); if (since === undefined) return null;
  starts.delete(key); return Math.max(0, event.receivedAt - since);
}
export async function mapConcurrent<Item>(items: readonly Item[], concurrency: number, action: (item: Item, index: number) => Promise<void>) {
  assert(Number.isSafeInteger(concurrency) && concurrency >= 1 && concurrency <= 1000);
  let next = 0, failed = false;
  const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, async () => { while (!failed) { const index = next++; if (index >= items.length) return; try { await action(items[index], index); } catch (error) { failed = true; throw error; } } }));
  const failures = results.filter((value): value is PromiseRejectedResult => value.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map(value => value.reason), "All active preparation workers settled after failure.");
}
async function enableReadSharing(client: PerformanceClient) {
  const headers = { [accountPrivacyVersionHeader]: "2" };
  const value = await client.requestJson("/api/account/privacy", { headers }, isAccountPrivacyV2);
  if (value.eligible && !value.sendReadReceipts) await client.requestJson("/api/account/privacy", { method: "PATCH", headers, body: { version: value.version, sendReadReceipts: true } }, isAccountPrivacyV2);
}
async function recipientCohort(context: PerformanceContext) {
  await context.assertOwned();
  const hot = context.handle.dataset.actors.find(actor => actor.userId === context.handle.dataset.hotRecipient.userId);
  assert(hot && hot.role === "student" && hot.age === "adult");
  assert(context.config.users >= 2, "Recipient fan-in requires at least two connected users.");
  const rows = await context.pool.query<{ conversationId: string; userId: string; identityId: string; email: string }>(`SELECT DISTINCT ON(u.id) c.id AS "conversationId",u.id AS "userId",other.id AS "identityId",u.email
    FROM conversation c JOIN conversation_participant participant ON participant."conversationId"=c.id
    JOIN messaging_identity other ON other.id=participant."identityId" JOIN "user" u ON u.id=other."userId"
    WHERE c.id=ANY($2::uuid[]) AND u.id<>$1 AND u.role='tutor' AND ${conversationAccessSql("$1", "c", "send")}
    ORDER BY u.id,c.id LIMIT $3`, [hot.userId, context.handle.dataset.hotRecipient.conversationIds, Math.min(500, context.config.users - 1)]);
  const actors: PerformanceActor[] = [hot], pairs: PerformancePair[] = [];
  for (const row of rows.rows) {
    const index = Number(/\.([0-9]+)@example\.test$/.exec(row.email)?.[1]); assert(Number.isSafeInteger(index));
    actors.push({ index, userId: row.userId, identityId: row.identityId, email: row.email, role: "tutor", age: "adult", messagingStatus: "enabled" });
    pairs.push({ conversationId: row.conversationId, senderUserId: row.userId, recipientUserId: hot.userId, senderIdentityId: row.identityId, recipientIdentityId: hot.identityId });
  }
  assert(pairs.length, "No current canonical tutor reply path exists for the hot recipient.");
  const selected = new Set(actors.map(actor => actor.userId));
  for (const actor of context.handle.dataset.actors) if (!selected.has(actor.userId) && actors.length < context.config.users) { selected.add(actor.userId); actors.push(actor); }
  assert.equal(actors.length, context.config.users);
  return { actors, pairs, descriptor: { recipientAccounts: 1, authorisedSenders: pairs.length, idleAccounts: actors.length - pairs.length - 1, membershipSource: "existing-canonical-send-authorized-owned-conversations", newlyCreatedConversations: 0 } };
}
export async function preparePerformanceCohort(context: PerformanceContext) {
  const { config, handle } = context, setup = new PerformanceMetrics(), metrics = new PerformanceMetrics(); setup.start();
  const began = performance.now(), fanIn = config.scenario === "recipient" ? await recipientCohort(context) : undefined;
  const actors = fanIn?.actors ?? handle.dataset.actors.slice(0, config.users); assert.equal(actors.length, config.users, "Seed enough sampled accounts for the requested connected users.");
  const cohortIds = new Set(actors.map(actor => actor.userId));
  const pairs = fanIn?.pairs ?? handle.dataset.pairs.filter(pair => cohortIds.has(pair.senderUserId) && cohortIds.has(pair.recipientUserId));
  assert(pairs.length || config.scenario === "idle", "The requested cohort has no seeded authorised conversation pair.");
  const allowed = new Map(actors.map(actor => [actor.userId, new Set<string>()]));
  for (const pair of pairs) { allowed.get(pair.senderUserId)!.add(pair.conversationId); allowed.get(pair.recipientUserId)!.add(pair.conversationId); }
  for (const actor of actors) if ([handle.dataset.controls.minor.userId, handle.dataset.controls.guardian.userId].includes(actor.userId)) allowed.get(actor.userId)!.add(handle.dataset.controls.supervisedConversationId);
  const observe = (value: PerformanceObservation) => { const name = operationNames[value.operation]; setup.record(name, value.durationMs, value.status, value.outcome); metrics.record(name, value.durationMs, value.status, value.outcome); };
  const typingStarts = new Map<string, number>();
  const clients = new Map<string, PerformanceClient>();
  for (const actor of actors) clients.set(actor.userId, createPerformanceClient({ baseUrl: config.webOrigin, userId: actor.userId, email: actor.email, password: handle.password, allowedConversationIds: [...allowed.get(actor.userId)!], observe, signal: context.signal, timeoutMs: 15000, maxRetainedEvents: config.scenario === "recipient" ? 10000 : 300,
    onRealtime(event) { if (event.kind === "typing") { const duration = consumePerformanceTypingStart(typingStarts, event); if (duration !== null) metrics.record("socket.typing", duration); } } }));
  const preparer = config.preparedSessions ? createOwnedBetterAuthPreparer({ pool: context.pool, baseURL: config.webOrigin, secret: handle.secret, assertLocalOwned: context.assertOwned }) : undefined;
  try {
    await mapConcurrent(actors, preparer ? 4 : 1, async actor => { context.signal.throwIfAborted(); const client = clients.get(actor.userId)!; if (preparer) await client.authenticatePrepared(preparer); else await client.authenticateHttp({ maxWaitMs: 3600000, maxAttempts: 1000 }); });
    await mapConcurrent(actors.slice(0, Math.min(10, actors.length)), 2, actor => clients.get(actor.userId)!.openMessages());
    const eligible = new Set(pairs.flatMap(pair => [pair.senderUserId, pair.recipientUserId]));
    const pilot = pairs[0]; if (pilot) await Promise.all([enableReadSharing(clients.get(pilot.senderUserId)!), enableReadSharing(clients.get(pilot.recipientUserId)!)]);
    const rampStart = performance.now();
    await mapConcurrent(actors, 20, async (actor, index) => {
      const desired = config.rampSeconds * 1000 * index / Math.max(1, actors.length - 1), remaining = desired - (performance.now() - rampStart);
      if (remaining > 0) await pause(remaining, undefined, { signal: context.signal });
      await clients.get(actor.userId)!.connect(config.realtimeOrigins[0]);
    });
    for (const actor of actors.filter(actor => eligible.has(actor.userId)).slice(0, 20)) {
      const ids = [...allowed.get(actor.userId)!].slice(0, 50); if (ids.length) clients.get(actor.userId)!.subscribePresence(ids);
    }
    setup.stop();
    return { clients, actors, pairs, metrics, setup: { durationMs: performance.now() - began, authentication: preparer ? "credential-verified-server-api-preparation-not-http-login-throughput" : "real-http-credentials-with-admission-pacing", ...(fanIn ? { recipientFanIn: fanIn.descriptor } : {}), metrics: setup.snapshot() }, typingStarts, close() { metrics.stop(); for (const client of clients.values()) client.close(); } };
  } catch (error) { for (const client of clients.values()) client.close(); throw error; }
}
type Cohort = Awaited<ReturnType<typeof preparePerformanceCohort>>;
type Attempt = { key: string; conversationId: string; senderUserId: string; recipientUserId: string; responseId?: string };
export async function runMixedPerformance(context: PerformanceContext, cohort: Cohort) {
  const { config } = context, { clients, pairs, metrics } = cohort;
  const directions = config.scenario === "recipient" ? pairs : pairs.flatMap(pair => [pair, { ...pair, senderUserId: pair.recipientUserId, recipientUserId: pair.senderUserId, senderIdentityId: pair.recipientIdentityId, recipientIdentityId: pair.senderIdentityId }]);
  const notification = ["burst", "recipient"].includes(config.scenario) ? await preparePerformanceBurstNotifications(context, clients, [...new Set(directions.map(pair => pair.recipientUserId))]) : undefined;
  const passiveQueueObservation = ["load", "soak"].includes(config.scenario), observeQueues = !!notification || passiveQueueObservation;
  const attempts: Attempt[] = [], inFlight = new Set<Promise<void>>(), busy = new Set<string>(), budget = new Map<string, number[]>();
  const steadySeconds = config.scenario === "idle" ? config.connectionSeconds : config.steadySeconds;
  const started = performance.now(), end = started + steadySeconds * 1000;
  let nextDirection = 0, offered = 0, shed = 0, budgetDeferred = 0, accepted = 0, acceptedInWindow = 0, background = 0, maximumConnections = 0, minimumConnections = Infinity;
  let deliveryTimeouts = 0, assertionFailures = 0, typingTimeouts = 0, typingAttempts = 0, reconnectFailures = 0;
  let windowEnded = started, connectionArea = 0, lastConnectionTime = started, lastConnectionCount = clients.size, executionFailure: string | undefined;
  const reconnecting = new Set<string>(), exhaustedReconnects = new Set<string>();
  const queueSamples: { elapsedMs: number; queue: NotificationQueueSnapshot }[] = [];
  const queueSampleIntervalMs = passiveQueueObservation ? 5000 : 1000;
  let nextQueueSample = started, queueSamplingMs = 0, queueSamplingErrors = 0;
  const databaseSamples: Awaited<ReturnType<typeof context.databaseSample>>[] = [];
  const captureQueue = async (force = false) => {
    const began = performance.now();
    if (!observeQueues || queueSamples.length >= 100000 || !force && began < nextQueueSample) return;
    context.signal.throwIfAborted(); nextQueueSample = began + queueSampleIntervalMs;
    try { const queue = await performanceNotificationQueue(context.pool); queueSamples.push({ elapsedMs: began - started, queue }); }
    catch (error) { queueSamplingErrors++; throw error; }
    finally { queueSamplingMs += performance.now() - began; }
  };
  const captureConnections = (at = Math.min(end, performance.now())) => { const count = [...clients.values()].filter(client => client.diagnostics().connected).length; connectionArea += lastConnectionCount * Math.max(0, at - lastConnectionTime); lastConnectionTime = at; lastConnectionCount = count; minimumConnections = Math.min(minimumConnections, count); maximumConnections = Math.max(maximumConnections, count); };
  const sample = async () => {
    captureConnections(); if (databaseSamples.length < 100000) databaseSamples.push(await context.databaseSample());
    await captureQueue();
    for (const [key, since] of cohort.typingStarts) if (performance.now() - since >= 15000) { cohort.typingStarts.delete(key); typingTimeouts++; metrics.record("socket.typing", performance.now() - since, 0, "unexpected"); }
    for (const client of clients.values()) if (!client.diagnostics().connected && !client.diagnostics().closed && !reconnecting.has(client.userId) && !exhaustedReconnects.has(client.userId) && inFlight.size < config.maxInFlight) {
      reconnecting.add(client.userId);
      const task = client.reconnect(config.realtimeOrigins[0], { maxAttempts: 3 }).catch(() => { exhaustedReconnects.add(client.userId); reconnectFailures++; }).finally(() => { reconnecting.delete(client.userId); inFlight.delete(task); }); inFlight.add(task);
    }
  };
  const pick = () => {
    const now = performance.now();
    for (let index = 0; index < directions.length; index++) {
      const pair = directions[nextDirection++ % directions.length]; if (busy.has(pair.conversationId)) continue;
      const times = (budget.get(pair.senderUserId) ?? []).filter(time => now - time < 60000); budget.set(pair.senderUserId, times);
      if (times.length < 28) { times.push(now); return pair; }
    }
    return null;
  };
  const send = async (pair: PerformancePair) => {
    if (attempts.length >= 200000) { executionFailure = "load-generator-ledger-ceiling"; context.abort(new Error("The bounded exact performance ledger reached its ceiling.")); return; }
    const sender = clients.get(pair.senderUserId)!, recipient = clients.get(pair.recipientUserId)!, key = randomUUID();
    const ordinal = attempts.length;
    const attempt: Attempt = { key, conversationId: pair.conversationId, senderUserId: pair.senderUserId, recipientUserId: pair.recipientUserId }; attempts.push(attempt); busy.add(pair.conversationId);
    const before = performance.now();
    try {
      const result = await sender.send(pair.conversationId, "Synthetic TS-RT-014 authorised load message.", key); attempt.responseId = result.message.id; accepted++; if (performance.now() <= end) acceptedInWindow++;
      try { const event = await recipient.waitForMessage(result.message.id); metrics.record("socket.delivery", Math.max(0, event.receivedAt - before)); } catch { if (!context.signal.aborted) { deliveryTimeouts++; metrics.record("socket.delivery", performance.now() - before, 0, "unexpected"); } }
      if (ordinal % 10 === 0 || config.scenario === "smoke") {
        const page = await recipient.history(pair.conversationId); assert(page.items.some(item => item.id === result.message.id));
        if (page.receiptProof) {
          const deliveryBefore = sender.receiptEvents(pair.conversationId);
          await recipient.delivery(pair.conversationId, [page.receiptProof]);
          if (pair.conversationId === pairs[0].conversationId) await performanceEventually(() => sender.receiptEvents(pair.conversationId) > deliveryBefore, { signal: context.signal, timeoutMs: 5000, description: "The actual body-delivery invalidation did not reach its sender." });
          const receiptBefore = sender.receiptEvents(pair.conversationId), readStarted = performance.now();
          await recipient.read(pair.conversationId, result.message.sequence, [page.receiptProof]);
          if (pair.conversationId === pairs[0].conversationId) {
            await performanceEventually(() => sender.receiptEvents(pair.conversationId) > receiptBefore, { signal: context.signal, timeoutMs: 5000, description: "A permitted conversation-specific read invalidation did not reach the sender." });
            const projection = await sender.receipts([pair.conversationId]); assert(projection.items.some(item => item.latestOutgoing?.messageId === result.message.id && item.latestOutgoing.status === "read"), "A receipt signal did not reconcile to the actual permitted Read projection.");
            metrics.record("socket.receipt", performance.now() - readStarted);
          }
        } else if (config.scenario === "smoke") throw new Error("The smoke recipient did not retrieve its actual negotiated body witness.");
      }
      if (ordinal === 0 && config.scenario === "smoke") { const replay = await sender.send(pair.conversationId, "Synthetic TS-RT-014 authorised load message.", key); assert(replay.idempotent && replay.message.id === result.message.id); }
    } catch (error) {
      if (!(error instanceof PerformanceClientError) && !context.signal.aborted) assertionFailures++;
    } finally { busy.delete(pair.conversationId); }
  };
  metrics.start(); let nextSample = started + 1000, nextBrowse = started, nextTyping = started;
  try {
    context.signal.throwIfAborted();
    await sample();
    for (let tick = 0; performance.now() < end; tick++) {
      context.signal.throwIfAborted(); const now = performance.now();
      if (now >= nextSample) { await sample(); nextSample = now + 1000; }
      const due = Math.min(Math.ceil(steadySeconds * config.messagesPerSecond), Math.floor((Math.min(now, end) - started) / 1000 * config.messagesPerSecond) + 1);
      while (offered < due) {
        offered++;
        if (inFlight.size >= config.maxInFlight) { shed++; continue; }
        const pair = pick(); if (!pair) { budgetDeferred++; continue; }
        const task = send(pair).finally(() => inFlight.delete(task)); inFlight.add(task);
      }
      if (config.scenario !== "idle" && pairs.length && now >= nextBrowse && inFlight.size < config.maxInFlight) {
        const pair = pairs[background++ % pairs.length], client = clients.get(pair.senderUserId)!;
        const action = background % 3 === 0 ? client.unread() : background % 3 === 1 ? client.conversations() : client.history(pair.conversationId);
        const task: Promise<void> = action.then(() => undefined, () => undefined).finally(() => inFlight.delete(task)); inFlight.add(task);
        nextBrowse = now + Math.max(100, 5000 / Math.max(1, Math.min(20, clients.size / 5)));
      }
      if (config.scenario !== "idle" && pairs.length && now >= nextTyping) { const pair = pairs[tick % pairs.length], client = clients.get(pair.senderUserId)!, key = `${pair.conversationId}:${pair.senderUserId}`; const previous = cohort.typingStarts.get(key); if (previous !== undefined) { typingTimeouts++; metrics.record("socket.typing", performance.now() - previous, 0, "unexpected"); } client.typing(pair.conversationId, false); cohort.typingStarts.set(key, performance.now()); typingAttempts++; client.typing(pair.conversationId, true); client.presenceActivity(); nextTyping = now + 5000; }
      await pause(10, undefined, { signal: context.signal });
    }
    windowEnded = Math.min(end, performance.now());
  } catch (error) { windowEnded = Math.min(end, performance.now()); executionFailure ??= context.signal.aborted ? "resource-ceiling-or-operator-abort" : error instanceof Error && error.name === "AssertionError" ? "generator-correctness-assertion" : "load-window-failed"; }
  finally {
    captureConnections(windowEnded); await Promise.allSettled([...inFlight]);
    if (!context.signal.aborted && cohort.typingStarts.size) {
      const remaining = [...cohort.typingStarts.values()].reduce((maximum, since) => Math.max(maximum, 1000 - (performance.now() - since)), 0);
      if (remaining > 0) await performanceEventually(() => cohort.typingStarts.size === 0, { signal: context.signal, timeoutMs: remaining, description: "Outstanding typing START deadline expired." }).catch(() => undefined);
      for (const [key, since] of cohort.typingStarts) { typingTimeouts++; metrics.record("socket.typing", performance.now() - since, 0, "unexpected"); cohort.typingStarts.delete(key); }
    }
    metrics.stop();
  }
  const durationMs = performance.now() - started, measuredSteadyMs = Math.max(0, windowEnded - started), measuredSteadySeconds = measuredSteadyMs / 1000;
  let partial = !!executionFailure || context.signal.aborted;
  if (observeQueues && !partial) try { await captureQueue(true); } catch { executionFailure = context.signal.aborted ? "resource-ceiling-or-operator-abort" : "final-notification-queue-snapshot-failed"; partial = true; }
  // Query by every attempted idempotency key, including requests whose response
  // failed after commit. A successful-response-only ledger could conceal loss.
  let committedRows = 0, missingSuccessfulCommits = 0, duplicatePersisted = 0, unexpectedPersistedScope = 0, recoveredCommitted = 0, missingAfterReconciliation = 0, unreadDiscrepancies = 0, verificationErrors = 0, unreadChecksCompleted = 0;
  let persistence: Awaited<ReturnType<typeof verifyPerformanceCommitBatches>> | undefined;
  const uniqueParticipants = [...new Set(pairs.flatMap(pair => [pair.senderUserId, pair.recipientUserId]))];
  if (!partial) try {
    persistence = await verifyPerformanceCommitBatches({ pool: context.pool, attempts, clients, signal: context.signal });
    ({ committedRows, missingSuccessfulCommits, duplicatePersisted, unexpectedPersistedScope, recoveredCommitted, missingAfterReconciliation, verificationErrors } = persistence);
    if (persistence.complete) for (const id of uniqueParticipants) {
      context.signal.throwIfAborted();
      try { await verifyPerformanceUnread(context.pool, clients.get(id)!); context.signal.throwIfAborted(); unreadChecksCompleted++; }
      catch (error) { if (!context.signal.aborted && error instanceof Error && error.name === "AssertionError") { unreadDiscrepancies++; unreadChecksCompleted++; } else { verificationErrors++; break; } }
    }
  } catch { verificationErrors++; }
  const verificationComplete = persistence?.complete === true && unreadChecksCompleted === uniqueParticipants.length && !verificationErrors && !context.signal.aborted;
  if (!partial && !verificationComplete) { partial = true; executionFailure ??= context.signal.aborted ? "resource-ceiling-or-operator-abort-during-verification" : "post-window-verification-incomplete"; }
  let notificationResult: unknown, notificationCleanup: { restored: number; failures: number } | undefined;
  const followupFailures: string[] = [];
  if (notification && !partial) { try { notificationResult = await notification.drain(); } catch { followupFailures.push("controlled-notification-recovery-failed"); executionFailure ??= "controlled-notification-recovery-failed"; notificationResult = { successful: false, verification: "NOT VERIFIED", ...notification.diagnostics() }; } }
  else if (notification) notificationResult = { successful: false, verification: "NOT VERIFIED", reason: "aborted-before-worker-recovery", ...notification.diagnostics() };
  if (notification) { try { notificationCleanup = await notification.close(); if (notificationCleanup.failures) { followupFailures.push("owned-notification-settings-cleanup-failed"); executionFailure ??= "owned-notification-settings-cleanup-failed"; } } catch { followupFailures.push("owned-notification-settings-cleanup-failed"); executionFailure ??= "owned-notification-settings-cleanup-failed"; } }
  const diagnostics = [...clients.values()].map(client => client.diagnostics());
  const unauthorized = diagnostics.reduce((sum, row) => sum + row.unauthorized, 0), invalidEvents = diagnostics.reduce((sum, row) => sum + row.invalidEvents, 0);
  const snapshot = metrics.snapshot();
  const httpRows = Object.entries(snapshot).filter(([name]) => name.startsWith("http.") || ["page.messages", "other", "auth.http"].includes(name)).map(([, row]) => row);
  const httpRequests = httpRows.reduce((sum, row) => sum + row.requests - row.cancelled, 0), unexpectedHttpFailures = httpRows.reduce((sum, row) => sum + row.unexpectedFailures, 0), admission = httpRows.reduce((sum, row) => sum + row.admissionRejected, 0);
  partial ||= !!executionFailure || context.signal.aborted;
  const correctnessVerification = partial || !verificationComplete ? "NOT VERIFIED" : "VERIFIED";
  const correctness = { verification: correctnessVerification, attemptedSends: attempts.length, committedMessages: correctnessVerification === "VERIFIED" ? committedRows : null, verifiedCommittedRows: committedRows, successfulResponses: accepted, missingSuccessfulCommits, duplicatePersisted, unexpectedPersistedScope, unauthorizedDeliveries: unauthorized, invalidRealtimeEvents: invalidEvents, missingAfterReconciliation, recoveredCommitted, unreadDiscrepancies, verificationErrors, unreadChecksCompleted, unreadChecksExpected: uniqueParticipants.length, deliveryTimeouts, assertionFailures, reconnectFailures, duplicateTransportEvents: diagnostics.reduce((sum, row) => sum + row.duplicates, 0), renderedDomDeduplication: "not-measured-by-node-client" };
  const consistencyFailures = missingSuccessfulCommits + duplicatePersisted + unexpectedPersistedScope + unauthorized + invalidEvents + missingAfterReconciliation + unreadDiscrepancies + assertionFailures;
  const targets: PerformanceTargetResult[] = evaluateLatencyTargets(snapshot, "metrics");
  targets.push({ metric: "unexpected-request-failure-rate", target: "<0.1%", actual: httpRequests ? unexpectedHttpFailures / httpRequests * 100 : null, status: partial ? "BLOCKED" : httpRequests ? unexpectedHttpFailures / httpRequests < 0.001 ? "PASS" : "FAIL" : "NOT TESTED", evidence: "HTTP observations only; socket samples and cancelled work excluded" });
  targets.push({ metric: "message-consistency-and-privacy", target: "zero discrepancies", actual: correctnessVerification === "VERIFIED" ? consistencyFailures : null, status: correctnessVerification !== "VERIFIED" ? "BLOCKED" : consistencyFailures ? "FAIL" : "PASS", evidence: "correctness" });
  targets.push({ metric: "realtime-delivery-failures", target: "zero timeouts", actual: deliveryTimeouts, status: partial ? "BLOCKED" : deliveryTimeouts ? "FAIL" : "PASS", evidence: "correctness.deliveryTimeouts" });
  targets.push({ metric: "typing-start-delivery-failures", target: "zero missing starts", actual: typingTimeouts, status: partial ? "BLOCKED" : typingAttempts ? typingTimeouts ? "FAIL" : "PASS" : "NOT TESTED", evidence: "actor-and-conversation-matched START attempts; STOP events excluded" });
  targets.push({ metric: "steady-minimum-connected-users", target: `>=${config.users}`, actual: Number.isFinite(minimumConnections) ? minimumConnections : 0, status: partial ? "BLOCKED" : minimumConnections >= config.users ? "PASS" : "FAIL", evidence: "one-second sampled steady connections" });
  const completedMessagesPerSecond = correctnessVerification === "VERIFIED" ? committedRows / Math.max(durationMs / 1000, 0.001) : null;
  if (["load", "burst", "moderate", "baseline", "soak", "stretch", "recipient"].includes(config.scenario)) targets.push({ metric: "configured-message-throughput", target: `>=${config.messagesPerSecond} committed messages/s`, actual: completedMessagesPerSecond, status: completedMessagesPerSecond === null ? "BLOCKED" : completedMessagesPerSecond >= config.messagesPerSecond ? "PASS" : "FAIL", evidence: "committed messages / actual window-plus-tail-drain duration" });
  const queuePeak = queueSamples.reduce((peak, sample) => Math.max(peak, sample.queue.pushPending + sample.queue.pushLeased + sample.queue.emailPendingIntents + sample.queue.emailProcessingIntents + sample.queue.emailPendingBatches + sample.queue.emailLeasedBatches), 0);
  const initialQueue = queueSamples[0]?.queue;
  const baselineQueueRows = initialQueue ? initialQueue.pushPending + initialQueue.pushLeased + initialQueue.emailPendingIntents + initialQueue.emailProcessingIntents + initialQueue.emailPendingBatches + initialQueue.emailLeasedBatches : null;
  return { durationMs, configuredSteadySeconds: steadySeconds, measuredSteadySeconds, tailDrainMs: Math.max(0, durationMs - measuredSteadyMs), partial: partial || !!executionFailure, ...(executionFailure ? { executionFailure } : {}), correctnessVerification,
    plannedOffered: Math.ceil(steadySeconds * config.messagesPerSecond), offered, schedulerUnsubmitted: Math.max(0, Math.ceil(measuredSteadySeconds * config.messagesPerSecond) - offered), shed, budgetDeferred, httpRequests, admissionRejected: admission, unexpectedHttpFailures,
    acceptedInWindow, acceptedAfterWindow: accepted - acceptedInWindow, acceptedMessagesPerSecondInWindow: measuredSteadySeconds ? acceptedInWindow / measuredSteadySeconds : null, completedMessagesPerSecond,
    maximumConnectedUsers: maximumConnections, minimumConnectedUsers: Number.isFinite(minimumConnections) ? minimumConnections : 0, meanConnectedUsers: measuredSteadyMs ? connectionArea / measuredSteadyMs : null, connectionSamplingMs: 1000,
    reconnectPolicy: "at-most3-fresh-HTTP-ticket-attempts-per-disconnect-with-exponential-backoff-and-jitter", reconnectFailures, typingAttempts, typingTimeouts, pendingTypingMeasurements: cohort.typingStarts.size,
    presence: { snapshots: diagnostics.reduce((sum, row) => sum + row.presenceSnapshots, 0), changes: diagnostics.reduce((sum, row) => sum + row.presenceChanges, 0), subscribedSourcesCeiling: 20, crossInstance: "unsupported-process-local-state" },
    latencyMeasurementScope: "successful observations in steady-window-and-tail-drain; failures/admission/cancellations separately counted", setup: cohort.setup, metrics: snapshot, targets, correctness, persistenceVerification: persistence, databaseSamples,
    ...(observeQueues ? { notificationQueues: { samples: queueSamples, sampleIntervalMs: queueSampleIntervalMs, maximumRetainedSamples: 100000, samplingDurationMs: queueSamplingMs, samplingErrors: queueSamplingErrors, baselineOutstandingRows: baselineQueueRows, peakOutstandingRows: queuePeak, maximumRowGrowth: baselineQueueRows === null ? null : Math.max(0, queuePeak - baselineQueueRows), queueUnits: "raw rows; email intents and logical batches reported separately", recovery: notification ? notificationResult : { status: "NOT TESTED", reason: "passive-observation-with-workers-disabled" }, cleanup: notificationCleanup, failures: followupFailures, scheduling: notification ? "workers-disabled-during-load; scheduled-delay-advanced-only-after-timed-HTTP-phase" : "passive-observation-only; workers-disabled; no-opt-in-setup-or-provider-drain", externalProviderCalls: 0 } } : {}),
    successful: !partial && !executionFailure && correctnessVerification === "VERIFIED" && consistencyFailures === 0 && deliveryTimeouts === 0 && typingTimeouts === 0 && reconnectFailures === 0 && minimumConnections >= config.users && (config.messagesPerSecond === 0 || accepted > 0) && (!httpRequests || unexpectedHttpFailures / httpRequests < 0.001) && (!config.enforceTargets || targets.every(row => row.status !== "FAIL")) };
}
export async function runLargeHistory(context: PerformanceContext, cohort: Cohort, options: Readonly<{
  /** Trusted pure-test control only; the CLI always uses real admission pacing. */
  waitForAdmission?(milliseconds: number, signal: AbortSignal): Promise<void>;
}> = {}) {
  const hot = context.handle.dataset.hotConversation, expected = new Set<string>(), seen = new Set<string>();
  let snapshotRows = 0, boundary: bigint | undefined, duplicateIds = 0, orderErrors = 0, pages = 0, admissionPauses = 0, traversalComplete = false;
  let phase = "snapshot-preflight", check = "minimum-seeded-history", failure: Readonly<{ phase: string; check: string; category: string }> | undefined;
  let concurrent: Promise<{ ok: true; value: Awaited<ReturnType<PerformanceClient["send"]>> } | { ok: false }> | undefined;
  let concurrentSendSuccess: boolean | null = null, concurrentArrivalVisible: boolean | null = null;
  try {
    assert(hot.messageCount >= 10000, "History scenario requires medium or large data with at least10000 messages.");
    const reader = cohort.clients.get(hot.recipientUserId)!, sender = cohort.clients.get(hot.senderUserId)!;
    check = "authorized-reader-and-sender"; assert(reader && sender);
    phase = "snapshot-query"; check = "numeric-snapshot-order";
    // Qualify the bigint source: unqualified `sequence` resolves to the text
    // output column and would put 9999 ahead of 10000 in PostgreSQL ORDER BY.
    const initial = await context.pool.query<{ id: string; sequence: string }>(`SELECT m.id,m.sequence::text FROM message m WHERE m."conversationId"=$1 ORDER BY m.sequence DESC LIMIT 100001`, [hot.id]);
    snapshotRows = initial.rows.length;
    check = "snapshot-size-ceiling"; assert(snapshotRows <= 100000, "Use the bounded100000-message snapshot ceiling.");
    check = "snapshot-not-empty"; assert(snapshotRows > 0, "The history snapshot cannot be empty.");
    boundary = BigInt(initial.rows[0].sequence); for (const row of initial.rows) expected.add(row.id);
    let last = boundary + BigInt(1), cursor: string | undefined;
    concurrent = sender.send(hot.id, "Synthetic concurrent history-page arrival.").then(value => ({ ok: true as const, value }), () => ({ ok: false as const }));
    cohort.metrics.start(); phase = "history-pagination";
    for (;;) {
      check = "history-page-request"; context.signal.throwIfAborted();
      const page = await reader.history(hot.id, cursor); pages++;
      const bounded = page.items.filter(item => BigInt(item.sequence) <= boundary!); let previous = BigInt(0);
      for (const item of bounded) { const sequence = BigInt(item.sequence); if (seen.has(item.id)) duplicateIds++; if (sequence <= previous || sequence >= last) orderErrors++; seen.add(item.id); previous = sequence; }
      if (bounded.length) last = BigInt(bounded[0].sequence);
      if (!page.nextCursor) break;
      cursor = page.nextCursor; check = "history-page-ceiling"; assert(pages <= 1000);
      if (pages % 150 === 0) { check = "history-admission-pause"; admissionPauses++; if (options.waitForAdmission) await options.waitForAdmission(60000, context.signal); else await pause(60000, undefined, { signal: context.signal }); }
    }
    traversalComplete = true; phase = "concurrent-submission"; check = "concurrent-send-success";
    const arrival = await concurrent; concurrentSendSuccess = arrival.ok;
    assert(arrival.ok, "The concurrent HTTP history submission failed; its promise settled before teardown.");
    phase = "snapshot-verification"; check = "snapshot-missing-duplicate-or-order";
    const missing = [...expected].filter(id => !seen.has(id)).length;
    assert.equal(missing + duplicateIds + orderErrors, 0, "Large history pagination lost, duplicated or reordered a bounded snapshot.");
    phase = "latest-arrival-verification"; check = "concurrent-arrival-in-latest-page";
    const latest = await reader.history(hot.id); concurrentArrivalVisible = latest.items.some(row => row.id === arrival.value.message.id);
    assert(concurrentArrivalVisible, "The concurrent arrival was absent from the authorized latest history page.");
    context.signal.throwIfAborted();
  } catch (error) {
    failure = { phase, check, category: context.signal.aborted ? "cancelled" : error instanceof Error && error.name === "AssertionError" ? "correctness-assertion-failed" : error instanceof Error && error.name === "PerformanceClientError" ? "authenticated-application-request-failed" : "history-verification-failed" };
  } finally {
    cohort.metrics.stop();
    // Settle the real submission even when paging fails, before caller teardown.
    if (concurrent) concurrentSendSuccess = (await concurrent).ok;
  }
  const missing = [...expected].filter(id => !seen.has(id)).length, successful = !failure && !context.signal.aborted;
  return {
    initialMessages: expected.size, snapshotRows, snapshotBoundary: boundary?.toString() ?? null, paginatedMessages: seen.size, observedMessageIds: seen.size,
    pages, traversalComplete, duplicateIds, orderErrors, missing, missingCountScope: traversalComplete ? "completed-snapshot-traversal" : "remaining-in-incomplete-traversal",
    concurrentSendSuccess, concurrentArrivalVisible, admissionPauses, admissionPauseMode: options.waitForAdmission ? "injected-pure-test-control" : "real-sixty-second-admission-pacing",
    partial: !traversalComplete || context.signal.aborted, successful, correctnessVerification: successful ? "VERIFIED" : "NOT VERIFIED", ...(failure ? { failure } : {}), metrics: cohort.metrics.snapshot(),
  };
}
export async function runOwnedReliability(context: PerformanceContext, cohort: Cohort, first: OwnedPerformanceService) {
  const pair = cohort.pairs[0], sender = cohort.clients.get(pair.senderUserId)!, recipient = cohort.clients.get(pair.recipientUserId)!;
  if (context.config.scenario === "sessions") {
    const actor = cohort.actors.find(actor => actor.userId === pair.recipientUserId)!;
    const device = createPerformanceClient({ baseUrl: context.config.webOrigin, userId: actor.userId, email: actor.email, password: context.handle.password, allowedConversationIds: cohort.pairs.filter(row => row.senderUserId === actor.userId || row.recipientUserId === actor.userId).map(row => row.conversationId), signal: context.signal });
    try { if (context.config.preparedSessions) await device.authenticatePrepared(createOwnedBetterAuthPreparer({ pool: context.pool, baseURL: context.config.webOrigin, secret: context.handle.secret, assertLocalOwned: context.assertOwned })); else await device.authenticateHttp({ maxWaitMs: 3600000, maxAttempts: 1000 }); return { ...await runMultiSessionReliability({ pool: context.pool, sender, firstDevice: recipient, secondDevice: device, conversationId: pair.conversationId, realtimeOrigin: first.origin, signal: context.signal }), extraDeviceAuthentication: context.config.preparedSessions ? "credential-verified-server-api" : "real-http-credentials" }; } finally { device.close(); }
  }
  let second = await context.startService("realtime", 1), currentFirst = first;
  const outsider = cohort.clients.get(context.handle.dataset.controls.outsider.userId);
  return runMultiInstanceReliability({ pool: context.pool, sender, recipient, outsider, conversationId: pair.conversationId, signal: context.signal,
    first: { origin: () => currentFirst.origin, start: async () => { if (!currentFirst.alive()) currentFirst = await context.startService("realtime", 0); }, stop: () => currentFirst.stop() },
    second: { origin: () => second.origin, start: async () => { if (!second.alive()) second = await context.startService("realtime", 1); }, stop: () => second.stop() } });
}
