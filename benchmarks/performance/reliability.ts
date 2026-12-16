import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Pool } from "pg";
import { accountPrivacyVersionHeader, isAccountPrivacyV2 } from "../../shared/account-privacy.js";
import { selectUnreadCounts } from "../../src/lib/messaging/unread.js";
import type { PerformanceClient } from "./client.js";

export type RealtimeInstanceControl = Readonly<{ origin(): string; start(): Promise<void>; stop(): Promise<void> }>;
export async function performanceEventually(check: () => boolean | Promise<boolean>, options: Readonly<{ timeoutMs?: number; signal?: AbortSignal; description: string }>) {
  const until = performance.now() + (options.timeoutMs ?? 15_000);
  while (!await check()) { options.signal?.throwIfAborted(); if (performance.now() >= until) throw new Error(options.description); await pause(25, undefined, { signal: options.signal }); }
}
export function comparePerformanceMessageSets(expected: readonly string[], persisted: readonly string[], received: readonly string[]) {
  if ([expected, persisted, received].some(values => values.length > 200_000)) throw new Error("Consistency comparison exceeded its explicit evidence bound.");
  const intended = new Set(expected), stored = new Set(persisted), delivered = new Set(received);
  return { expected: intended.size, persisted: stored.size, received: delivered.size,
    duplicatePersisted: persisted.length - stored.size, duplicateRecipientEvents: received.length - delivered.size,
    missingPersisted: [...intended].filter(id => !stored.has(id)).length,
    missingReceived: [...intended].filter(id => !delivered.has(id)).length,
    unexpectedPersisted: [...stored].filter(id => !intended.has(id)).length,
    unexpectedReceived: [...delivered].filter(id => !intended.has(id)).length };
}
export type PerformanceCommitAttempt = Readonly<{ key: string; conversationId: string; senderUserId: string; recipientUserId: string; responseId?: string }>;
/** The settled logical ledger uses globally unique request keys. Only one batch
 * of rows/maps and its actually unseen identifiers survive at a time. */
export async function verifyPerformanceCommitBatches(options: Readonly<{
  pool: Pick<Pool, "query">; attempts: readonly PerformanceCommitAttempt[];
  clients: ReadonlyMap<string, Pick<PerformanceClient, "hasReceived" | "sync" | "history">>; signal: AbortSignal;
}>) {
  assert(options.attempts.length <= 200000, "The exact commit ledger exceeded its explicit ceiling.");
  const keyReferences = new Set<string>();
  let committedRows = 0, missingSuccessfulCommits = 0, duplicatePersisted = 0, unexpectedPersistedScope = 0, recoveredCommitted = 0, missingAfterReconciliation = 0;
  let verificationErrors = 0, processedAttempts = 0, batches = 0, maximumBatchKeys = 0, maximumBatchRows = 0, maximumUnseenIds = 0, cancelled = false, phase = "persistence";
  let failure: string | undefined;
  try {
    for (let offset = 0; offset < options.attempts.length; offset += 1000) {
      options.signal.throwIfAborted(); phase = "persistence";
      const batch = options.attempts.slice(offset, offset + 1000);
      const byKey = new Map(batch.map(attempt => [attempt.key, { attempt, rows: 0, responseMatched: false }]));
      for (const attempt of batch) { assert(!keyReferences.has(attempt.key), "The logical attempt ledger reused a request key."); keyReferences.add(attempt.key); }
      maximumBatchKeys = Math.max(maximumBatchKeys, batch.length);
      const result = await options.pool.query<{ id: string; clientMessageId: string; conversationId: string; senderUserId: string }>(`SELECT m.id,m."clientMessageId",m."conversationId",sender."userId" AS "senderUserId"
        FROM message m JOIN messaging_identity sender ON sender.id=m."senderIdentityId"
        WHERE m."clientMessageId"=ANY($1::uuid[]) LIMIT 2001`, [batch.map(attempt => attempt.key)]);
      options.signal.throwIfAborted();
      maximumBatchRows = Math.max(maximumBatchRows, result.rows.length);
      assert(result.rows.length <= 2000, "A verification batch exceeded its bounded duplicate-row allowance.");
      const unseen = new Map<string, { client: Pick<PerformanceClient, "hasReceived" | "sync" | "history">; conversationId: string; ids: Set<string> }>();
      let unseenIds = 0;
      for (const row of result.rows) {
        const stored = byKey.get(row.clientMessageId); assert(stored, "Persistence returned an unrequested logical key."); stored.rows++;
        const attempt = stored.attempt;
        if (row.conversationId !== attempt.conversationId || row.senderUserId !== attempt.senderUserId) { unexpectedPersistedScope++; continue; }
        committedRows++; if (attempt.responseId === row.id) stored.responseMatched = true;
        const client = options.clients.get(attempt.recipientUserId); assert(client, "The settled recipient client is unavailable.");
        if (!client.hasReceived(row.conversationId, row.id)) {
          const key = `${attempt.recipientUserId}:${row.conversationId}`;
          let group = unseen.get(key); if (!group) { group = { client, conversationId: row.conversationId, ids: new Set() }; unseen.set(key, group); }
          if (!group.ids.has(row.id)) { group.ids.add(row.id); unseenIds++; }
        }
      }
      for (const { attempt, rows, responseMatched } of byKey.values()) { duplicatePersisted += Math.max(0, rows - 1); if (attempt.responseId && !responseMatched) missingSuccessfulCommits++; }
      maximumUnseenIds = Math.max(maximumUnseenIds, unseenIds); batches++; processedAttempts += batch.length;
      phase = "recipient-reconciliation";
      for (const group of unseen.values()) {
        options.signal.throwIfAborted();
        await group.client.sync(); options.signal.throwIfAborted();
        let cursor: string | undefined, pages = 0;
        const before = group.ids.size;
        while (group.ids.size && pages < 1000) {
          options.signal.throwIfAborted(); const page = await group.client.history(group.conversationId, cursor); options.signal.throwIfAborted(); pages++;
          for (const item of page.items) if (item.conversationId === group.conversationId) group.ids.delete(item.id);
          cursor = page.nextCursor ?? undefined; if (!cursor) break;
        }
        recoveredCommitted += before - group.ids.size;
        assert(!group.ids.size || pages < 1000 || !cursor, "Recipient reconciliation exceeded its existing1000-page ceiling.");
        missingAfterReconciliation += group.ids.size;
      }
    }
    options.signal.throwIfAborted();
  } catch {
    cancelled = options.signal.aborted; verificationErrors++;
    failure = cancelled ? "aborted-during-verification" : `bounded-${phase}-verification-failed`;
  }
  return { committedRows, missingSuccessfulCommits, duplicatePersisted, unexpectedPersistedScope, recoveredCommitted, missingAfterReconciliation,
    verificationErrors, cancelled, complete: !verificationErrors && processedAttempts === options.attempts.length,
    processedAttempts, batches, maximumBatchKeys, maximumBatchRows, maximumUnseenIds, maximumRetainedKeyReferences: keyReferences.size,
    ...(failure ? { failure } : {}), rowRetention: "one-at-most1000-key-batch-and-its-unseen-identifiers" };
}
async function readSharing(client: PerformanceClient, enabled: boolean) {
  const headers = { [accountPrivacyVersionHeader]: "2" };
  const current = await client.requestJson("/api/account/privacy", { headers }, isAccountPrivacyV2);
  if (!current.eligible && enabled) throw new Error("The reliability recipient must be an eligible adult.");
  if (current.sendReadReceipts !== enabled) await client.requestJson("/api/account/privacy", { method: "PATCH", headers, body: { version: current.version, sendReadReceipts: enabled } }, isAccountPrivacyV2);
  return current.sendReadReceipts;
}
export async function verifyPerformanceUnread(pool: Pool, client: PerformanceClient) {
  const [actual, expected] = await Promise.all([client.unread(), selectUnreadCounts(pool, client.userId)]);
  assert.deepEqual(actual, expected, "HTTP unread totals differ from the authoritative permission-aware private cursor query.");
  return { unreadMessages: actual.unreadMessages, unreadConversations: actual.unreadConversations };
}
async function applyRealBodyReceipt(client: PerformanceClient, conversationId: string, messageId: string, sequence: string, beforeRead?: () => Promise<void>) {
  const page = await client.history(conversationId);
  assert(page.items.some(item => item.id === messageId), "The recipient did not retrieve the actual committed body.");
  assert(page.receiptProof, "The real body response did not issue its negotiated receipt witness.");
  await client.delivery(conversationId, [page.receiptProof]);
  await beforeRead?.();
  await client.read(conversationId, sequence, [page.receiptProof]);
}

/** Genuine caller-owned HTTP/session/socket exercise; no fabricated tickets or
 * session resolvers, no production service disruption, and no socket adapter. */
export async function runMultiInstanceReliability(options: Readonly<{
  pool: Pool; sender: PerformanceClient; recipient: PerformanceClient; outsider?: PerformanceClient;
  conversationId: string; first: RealtimeInstanceControl; second: RealtimeInstanceControl; signal?: AbortSignal;
}>) {
  const { sender, recipient, outsider, conversationId } = options, started = performance.now();
  assert.notEqual(sender.userId, recipient.userId);
  assert.notEqual(options.first.origin(), options.second.origin());
  const originalSender = await readSharing(sender, true), originalRecipient = await readSharing(recipient, true);
  let secondStopped = false;
  const committed: string[] = [], received: string[] = [], requestKeys: string[] = [];
  try {
    await Promise.all([sender.connect(options.first.origin()), recipient.connect(options.second.origin()), ...(outsider ? [outsider.connect(options.second.origin())] : [])]);
    await recipient.sync();
    const key = randomUUID(); requestKeys.push(key);
    const first = await sender.send(conversationId, "Synthetic multi-instance consistency message.", key); committed.push(first.message.id);
    await recipient.waitForMessage(first.message.id); received.push(first.message.id);
    const repeated = await sender.send(conversationId, "Synthetic multi-instance consistency message.", key);
    assert(repeated.idempotent && repeated.message.id === first.message.id, "Repeated HTTP submission persisted a duplicate message.");
    const beforeDelivery = sender.receiptEvents(conversationId); let beforeRead = beforeDelivery;
    await applyRealBodyReceipt(recipient, conversationId, first.message.id, first.message.sequence, async () => { await performanceEventually(() => sender.receiptEvents(conversationId) > beforeDelivery, { signal: options.signal, description: "Body-delivery receipt invalidation did not reach the other instance." }); beforeRead = sender.receiptEvents(conversationId); });
    await performanceEventually(async () => sender.receiptEvents(conversationId) > beforeRead && (await sender.receipts([conversationId])).items.some(item => item.latestOutgoing?.messageId === first.message.id && item.latestOutgoing.status === "read"), { signal: options.signal, description: "Permitted conversation-specific Read propagation did not reconcile across instances." });
    await verifyPerformanceUnread(options.pool, recipient);
    await options.second.stop(); secondStopped = true;
    const second = await sender.send(conversationId, "Synthetic committed work during owned instance outage."); committed.push(second.message.id);
    await recipient.connect(options.first.origin());
    let recoveryPages = 0, recovered = false;
    do { const page = await recipient.sync(); recoveryPages++; recovered ||= page.requiresFullSync || page.changes.some(item => item.conversationId === conversationId); if (!page.hasMore) break; assert(recoveryPages < 20, "Durable recovery did not remain bounded."); } while (true);
    const recoveredBodies = await recipient.history(conversationId);
    assert(recovered && recoveredBodies.items.some(item => item.id === second.message.id), "Cross-instance reconnect failed to recover the committed body from durable state."); received.push(second.message.id);
    await options.second.start(); secondStopped = false;
    await recipient.connect(options.second.origin());
    const third = await sender.send(conversationId, "Synthetic message after owned realtime restart."); committed.push(third.message.id);
    await recipient.waitForMessage(third.message.id); received.push(third.message.id);
    const persisted = await options.pool.query<{ id: string }>('SELECT id FROM message WHERE "conversationId"=$1 AND (id=ANY($2::uuid[]) OR "clientMessageId"=ANY($3::uuid[]))', [conversationId, committed, requestKeys]);
    const comparison = comparePerformanceMessageSets(committed, persisted.rows.map(row => row.id), received);
    assert.equal(comparison.duplicatePersisted + comparison.missingPersisted + comparison.missingReceived + comparison.unexpectedPersisted + comparison.unexpectedReceived, 0);
    assert.equal(outsider?.diagnostics().received ?? 0, 0, "An unrelated account received a private message event.");
    for (const client of [sender, recipient, ...(outsider ? [outsider] : [])]) assert.equal(client.diagnostics().unauthorized + client.diagnostics().invalidEvents, 0);
    await verifyPerformanceUnread(options.pool, recipient);
    return { durationMs: performance.now() - started, instances: 2, committedMessages: committed.length, consistency: comparison, recoveryPages,
      duplicateSocketEventsObserved: sender.diagnostics().duplicates + recipient.diagnostics().duplicates,
      recipientEvidence: "unique-event-identifiers-plus-authorized-durable-body-reconciliation-not-DOM-rendering",
      genuineHttp: true, genuineTickets: true, realBodyReceiptWitnesses: true, outsiderChecked: !!outsider,
      transport: "websocket-only", pollingAffinity: "not-tested", crossInstanceTypingAndPresence: "unsupported-process-local-state" };
  } finally {
    const cleanup = await Promise.allSettled([readSharing(sender, originalSender), readSharing(recipient, originalRecipient), ...(secondStopped ? [options.second.start()] : [])]);
    sender.disconnect(); recipient.disconnect(); outsider?.disconnect();
    if (cleanup.some(result => result.status === "rejected")) throw new Error("Independent multi-instance cleanup did not restore every owned setting/service.");
  }
}

export async function runMultiSessionReliability(options: Readonly<{
  pool: Pool; sender: PerformanceClient; firstDevice: PerformanceClient; secondDevice: PerformanceClient;
  conversationId: string; realtimeOrigin: string; signal?: AbortSignal;
}>) {
  const { sender, firstDevice, secondDevice, conversationId } = options;
  assert.equal(firstDevice.userId, secondDevice.userId);
  assert(firstDevice.identity() && secondDevice.identity());
  assert.notEqual(firstDevice.identity()!.sessionId, secondDevice.identity()!.sessionId, "Independent devices must use separately authenticated sessions.");
  const tab = firstDevice.forkTab();
  try {
    await Promise.all([firstDevice.connect(options.realtimeOrigin), secondDevice.connect(options.realtimeOrigin), tab.connect(options.realtimeOrigin)]);
    const result = await sender.send(conversationId, "Synthetic multi-session unread consistency message.");
    await Promise.all([firstDevice.waitForMessage(result.message.id), secondDevice.waitForMessage(result.message.id), tab.waitForMessage(result.message.id)]);
    const firstReadEvents = firstDevice.readPositionEvents(conversationId), tabReadEvents = tab.readPositionEvents(conversationId);
    await applyRealBodyReceipt(secondDevice, conversationId, result.message.id, result.message.sequence);
    await performanceEventually(() => firstDevice.readPositionEvents(conversationId) > firstReadEvents && tab.readPositionEvents(conversationId) > tabReadEvents, { signal: options.signal, description: "Private read-position changes did not propagate to both other authenticated sessions/tabs." });
    const state = await Promise.all([verifyPerformanceUnread(options.pool, firstDevice), verifyPerformanceUnread(options.pool, secondDevice), verifyPerformanceUnread(options.pool, tab)]);
    assert.deepEqual(state[0], state[1]); assert.deepEqual(state[1], state[2]);
    await firstDevice.signOut();
    await performanceEventually(() => !tab.diagnostics().connected, { signal: options.signal, description: "Session revocation did not disconnect its other authenticated tab." });
    assert(secondDevice.diagnostics().connected && secondDevice.diagnostics().authenticated, "Logging out one device revoked the independent session.");
    await verifyPerformanceUnread(options.pool, secondDevice);
    return { independentSessions: 2, tabs: 3, sharedPrivateReadReconciled: true, revokedSessionTabsDisconnected: true, independentSessionPreserved: true, renderedDomDeduplication: "not-measured-node-client" };
  } finally { tab.close(); firstDevice.disconnect(); secondDevice.disconnect(); }
}
