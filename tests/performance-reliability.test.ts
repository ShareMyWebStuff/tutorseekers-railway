import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createPerformanceClient, PerformanceClientError, PerformanceCookieJar, performanceRetryAfter, type PerformanceClientOptions } from "../benchmarks/performance/client.js";
import { comparePerformanceMessageSets } from "../benchmarks/performance/reliability.js";
import { createPerformanceEmailProvider } from "../benchmarks/performance/notification-load.js";
import type { EmailRequest } from "../shared/server/email-provider.js";
import { messagingSyncCursorHeader, messagingSyncVersionHeader } from "../shared/messaging-sync.js";
import { selectPerformanceNotificationPairs } from "../benchmarks/performance/notification-scenario.js";
import { createPerformanceSeedModel } from "../benchmarks/performance/seed-model.js";
import { PerformanceMetrics, evaluateLatencyTargets } from "../benchmarks/performance/metrics.js";
import { mapConcurrent, consumePerformanceTypingStart, runMixedPerformance } from "../benchmarks/performance/runner.js";
import { parsePerformanceConfig } from "../benchmarks/performance/config.js";
import type { PerformanceContext } from "../benchmarks/performance/context.js";
import { getEventListeners } from "node:events";

const actor = randomUUID();
const options = (fetch: typeof globalThis.fetch): PerformanceClientOptions => ({ baseUrl: "http://localhost:3000", userId: actor, email: "synthetic@example.test", password: "Fictional-performance-password-only", allowedConversationIds: [], fetch });
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

test("performance cookie state replaces rotated values and clears only revoked cookies without diagnostic disclosure", () => {
  const jar = new PerformanceCookieJar(), first = new Headers(); first.append("Set-Cookie", "session=opaque-a; Path=/; HttpOnly"); first.append("Set-Cookie", "cache=opaque-cache; Path=/"); jar.accept(first);
  assert.equal(jar.size, 2);
  jar.accept(new Headers({ "Set-Cookie": "session=opaque-b; Path=/; HttpOnly" }));
  assert.equal(jar.header(), "session=opaque-b; cache=opaque-cache");
  jar.accept(new Headers({ "Set-Cookie": "session=; Max-Age=0; Path=/" })); assert.equal(jar.header(), "cache=opaque-cache"); jar.clear(); assert.equal(jar.size, 0);
});

test("performance Retry-After respects numeric and date boundaries without infinite or negative waits", () => {
  assert.equal(performanceRetryAfter("2"), 2000);
  assert.equal(performanceRetryAfter(new Date(5000).toUTCString(), 0), 5000);
  assert.equal(performanceRetryAfter("not-a-date"), 1000);
  assert.equal(performanceRetryAfter("99999999999999999"), 3_600_000);
  assert.equal(performanceRetryAfter(new Date(0).toUTCString(), 5000), 100);
});

test("performance consistency distinguishes lost commits, recipient gaps, duplicates and unauthorized identifiers", () => {
  const result = comparePerformanceMessageSets(["a", "b"], ["a", "a", "foreign"], ["b", "b", "outsider"]);
  assert.deepEqual(result, { expected: 2, persisted: 2, received: 2, duplicatePersisted: 1, duplicateRecipientEvents: 1, missingPersisted: 1, missingReceived: 1, unexpectedPersisted: 1, unexpectedReceived: 1 });
  assert.throws(() => comparePerformanceMessageSets(new Array<string>(200001).fill("a"), [], []), /bound/);
});

test("the performance HTTP client rejects foreign-origin paths before credentials or network work", async () => {
  let calls = 0; const client = createPerformanceClient(options(async () => { calls++; return Response.json({}); }));
  await assert.rejects(client.requestJson("https://example.test/private", {}, object), /same-origin/);
  await assert.rejects(client.requestJson("//example.test/private", {}, object), /same-origin/);
  assert.equal(calls, 0); client.close();
});

test("closing a performance client releases an ignored-abort transport and preserves in-flight ceilings", { timeout: 2000 }, async () => {
  let calls = 0; const client = createPerformanceClient({ ...options(async () => { calls++; return new Promise<Response>(() => undefined); }), maxInFlight: 1 });
  const pending = client.requestJson("/api/messaging/unread-count", {}, object);
  const failure = assert.rejects(pending, (error: unknown) => error instanceof PerformanceClientError && error.category === "cancelled");
  await assert.rejects(client.requestJson("/api/messaging/unread-count", {}, object), (error: unknown) => error instanceof PerformanceClientError && error.category === "capacity");
  client.close(); await failure; assert.equal(calls, 1); assert.equal(client.diagnostics().activeRequests, 0);
});

test("an oversized HTTP response is bounded and never retained in performance diagnostics", async () => {
  const client = createPerformanceClient(options(async () => new Response(new Uint8Array(2_097_153))));
  try { await assert.rejects(client.requestJson("/api/messaging/unread-count", {}, object), (error: unknown) => error instanceof PerformanceClientError && error.category === "capacity"); assert.equal(client.diagnostics().activeRequests, 0); }
  finally { client.close(); }
});

test("a real request deadline is an unexpected failure while caller shutdown remains cancellation", { timeout: 2000 }, async () => {
  const observed: { outcome: string }[] = [];
  const client = createPerformanceClient({ ...options(async () => new Promise<Response>(() => undefined)), timeoutMs: 100, observe: value => observed.push(value) });
  try { await assert.rejects(client.requestJson("/api/messaging/unread-count", {}, object), (error: unknown) => error instanceof PerformanceClientError && error.category === "http" && error.timedOut); assert.equal(client.diagnostics().unexpectedFailures, 1); assert.deepEqual(observed.map(value => value.outcome), ["unexpected"]); }
  finally { client.close(); }
});

test("malformed successful HTTP DTOs produce one failed observation and never expose their body", async () => {
  const observed: { outcome: string }[] = [], canary = "SYNTHETIC-PRIVATE-BODY-CANARY";
  const client = createPerformanceClient({ ...options(async () => Response.json({ private: canary })), observe: value => observed.push(value) });
  try { await assert.rejects(client.unread(), (error: unknown) => error instanceof PerformanceClientError && error.category === "validation" && !error.message.includes(canary)); assert.deepEqual(observed.map(value => value.outcome), ["unexpected"]); assert.equal(client.diagnostics().unexpectedFailures, 1); assert(!JSON.stringify(client.diagnostics()).includes(canary)); }
  finally { client.close(); }
});

test("HTTP credential sessions share cookie ownership across tabs and real sign-out clears that shared session", async () => {
  const sessionId = randomUUID(); let signIns = 0;
  const client = createPerformanceClient(options(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/auth/sign-in/email") { signIns++; assert.equal(init?.method, "POST"); return Response.json({ user: { id: actor } }, { headers: { "Set-Cookie": "session=fictional-signed-cookie; Path=/; HttpOnly" } }); }
    assert.equal(new Headers(init?.headers).get("Cookie"), "session=fictional-signed-cookie");
    if (url.pathname === "/api/auth/get-session") return Response.json({ user: { id: actor }, session: { id: sessionId } });
    assert.equal(url.pathname, "/api/auth/sign-out"); return Response.json({ success: true }, { headers: { "Set-Cookie": "session=; Path=/; Max-Age=0" } });
  }));
  try { await client.authenticateHttp(); const tab = client.forkTab(); try { assert.deepEqual(tab.identity(), client.identity()); assert.equal(signIns, 1); await client.signOut(); assert.equal(tab.identity(), null); assert.equal(tab.diagnostics().authenticated, false); } finally { tab.close(); } }
  finally { client.close(); }
});

test("durable recovery sends the retained opaque cursor in its actual header on the second page", async () => {
  const seen: { path: string; cursor: string | null; version: string | null }[] = [];
  const client = createPerformanceClient(options(async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers); seen.push({ path: url.pathname + url.search, cursor: headers.get(messagingSyncCursorHeader), version: headers.get(messagingSyncVersionHeader) });
    return Response.json({ version: 2, nextCursor: seen.length === 1 ? "opaque.cursor.one" : "opaque.cursor.two", hasMore: seen.length === 1, requiresFullSync: false, changes: [] });
  }));
  try { await client.sync(); await client.sync(); assert.deepEqual(seen, [{ path: "/api/messaging/sync", cursor: null, version: "2" }, { path: "/api/messaging/sync", cursor: "opaque.cursor.one", version: "2" }]); }
  finally { client.close(); }
});

test("history pagination uses the actual sequence parameter and retains only the real response witness", async () => {
  const id = randomUUID(); const witness = { proof: `r1.e30.${"a".repeat(43)}`, fromSequence: "1", toSequence: "2" };
  const client = createPerformanceClient(options(async input => { const url = new URL(String(input)); assert.equal(url.searchParams.get("beforeSequence"), "51"); assert.equal(url.searchParams.get("limit"), "50"); assert.equal(url.searchParams.has("cursor"), false); return Response.json({ items: [], nextCursor: null, receiptProof: witness }); }));
  try { assert.deepEqual((await client.history(id, "51")).receiptProof, witness); }
  finally { client.close(); }
});

test("the bounded fake email provider verifies stable requests without retaining raw recipients or bodies", async () => {
  const controlled = createPerformanceEmailProvider({ maxAcceptedKeys: 1, maxPhysicalRequests: 3 });
  const request: EmailRequest = { to: "private-synthetic@example.test", from: "Synthetic <capture@example.test>", subject: "Private synthetic subject", html: "Private synthetic HTML", text: "Private synthetic body", idempotencyKey: randomUUID() };
  try {
    const first = await controlled.provider.send(request, new AbortController().signal, async () => true);
    const second = await controlled.provider.send(request, new AbortController().signal, async () => true);
    assert.deepEqual(first, second); assert.equal(controlled.diagnostics().accepted, 1); assert.equal(controlled.diagnostics().idempotentReplays, 1);
    await assert.rejects(controlled.provider.send({ ...request, text: "A changed request" }, new AbortController().signal, async () => true), /changed/);
    const diagnostics = JSON.stringify(controlled.diagnostics()); for (const secret of [request.to, request.from, request.subject, request.html, request.text, request.idempotencyKey]) assert(!diagnostics.includes(secret));
    assert.equal(controlled.diagnostics().retainedRawRequests, 0); assert.equal(controlled.diagnostics().externalNetworkRequests, 0);
  } finally { controlled.close(); }
});

test("provider cancellation is validated before physical acceptance and timeout releases on real abort", { timeout: 2000 }, async () => {
  const controlled = createPerformanceEmailProvider({ outcomes: ["timeout"] });
  const request: EmailRequest = { to: "synthetic@example.test", from: "capture@example.test", subject: "Synthetic", html: "Synthetic", text: "Synthetic", idempotencyKey: randomUUID() };
  try {
    assert.deepEqual(await controlled.provider.send(request, new AbortController().signal, async () => false), { kind: "cancelled" }); assert.equal(controlled.diagnostics().physicalRequests, 0);
    const controller = new AbortController(), pending = controlled.provider.send(request, controller.signal, async () => true);
    await new Promise<void>(resolve => setImmediate(resolve)); controller.abort(); assert.deepEqual(await pending, { kind: "retry", category: "temporary" }); assert.equal(controlled.diagnostics().active, 0);
  } finally { controlled.close(); }
});

test("the bounded email fake stops physical submission at its explicit ceiling", async () => {
  const controlled = createPerformanceEmailProvider({ maxPhysicalRequests: 1 });
  const request: EmailRequest = { to: "synthetic@example.test", from: "capture@example.test", subject: "Synthetic", html: "Synthetic", text: "Synthetic", idempotencyKey: randomUUID() };
  try { await controlled.provider.send(request, new AbortController().signal, async () => true); await assert.rejects(controlled.provider.send({ ...request, idempotencyKey: randomUUID() }, new AbortController().signal, async () => true), /ceiling/); assert.equal(controlled.diagnostics().physicalRequests, 1); assert.equal(controlled.diagnostics().ceilingBreaches, 1); }
  finally { controlled.close(); }
});

test("representative notification selection reaches1000 distinct sampled authorized adults without selecting controls", () => {
  const model = createPerformanceSeedModel({ profile: "large", seed: "notification-selection", runId: randomUUID(), sampleUsers: 5000 });
  const chosen = selectPerformanceNotificationPairs(model, 1000), actors = new Map(model.actors.map(actor => [actor.userId, actor]));
  assert.equal(chosen.length, 1000); assert.equal(new Set(chosen.map(pair => pair.recipientUserId)).size, 1000);
  for (const pair of chosen) { const recipient = actors.get(pair.recipientUserId)!; assert.equal(recipient.age, "adult"); assert.equal(recipient.messagingStatus, "enabled"); assert.notEqual(pair.senderUserId, pair.recipientUserId); }
  assert.throws(() => selectPerformanceNotificationPairs(model, 1501), /1500/);
});

test("performance metrics honor explicit failures on200 responses and exclude cancelled work from successful latency", () => {
  const metrics = new PerformanceMetrics(); metrics.start();
  metrics.record("http.send", 3, 200, "unexpected"); metrics.record("http.send", 4, 0, "cancelled"); metrics.record("http.send", 5, 429, "rate_limited"); metrics.record("http.send", 299, 200, "ok"); metrics.stop();
  const row = metrics.snapshot()["http.send"]; assert.equal(row.requests, 4); assert.equal(row.unexpectedFailures, 1); assert.equal(row.cancelled, 1); assert.equal(row.admissionRejected, 1); assert.equal(row.samples, 1); assert.equal(row.p95Ms, 299);
  assert.equal(evaluateLatencyTargets(metrics.snapshot(), "unit").find(target => target.metric === "http.send.p95Ms")?.status, "PASS");
  const boundary = new PerformanceMetrics(); boundary.start(); boundary.record("http.send", 300); assert.equal(evaluateLatencyTargets(boundary.snapshot(), "unit").find(target => target.metric === "http.send.p95Ms")?.status, "FAIL");
});

test("bounded preparation waits for every already-active worker before rejecting and stops admitting new work", async () => {
  let release!: () => void, secondEntered!: () => void, settled = false;
  const gate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { secondEntered = resolve; }), visited: number[] = [];
  const result = mapConcurrent([0, 1, 2], 2, async item => { visited.push(item); if (item === 0) { await entered; throw new Error("Controlled preparation failure."); } secondEntered(); await gate; });
  const failure = assert.rejects(result, AggregateError).then(() => { settled = true; });
  await entered; await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(settled, false); release(); await failure; assert.deepEqual(visited, [0, 1]);
});

test("typing timing consumes only the intended actor's START and never STOP or another participant", () => {
  const starts = new Map([["conversation:sender", 100]]);
  assert.equal(consumePerformanceTypingStart(starts, { isTyping: false, conversationId: "conversation", participantId: "sender", receivedAt: 101 }), null);
  assert.equal(consumePerformanceTypingStart(starts, { isTyping: true, conversationId: "conversation", participantId: "other", receivedAt: 102 }), null);
  assert.equal(starts.size, 1);
  assert.equal(consumePerformanceTypingStart(starts, { isTyping: true, conversationId: "conversation", participantId: "sender", receivedAt: 140 }), 40); assert.equal(starts.size, 0);
});

test("aborting a message observer releases its timer and external abort listener", async () => {
  const controller = new AbortController(), client = createPerformanceClient({ ...options(async () => { throw new Error("No HTTP request is expected."); }), signal: controller.signal });
  const pending = client.waitForMessage(randomUUID()), failure = assert.rejects(pending, (error: unknown) => error instanceof PerformanceClientError && error.category === "cancelled");
  controller.abort(); await failure; assert.equal(client.diagnostics().pendingWaiters, 0); assert.equal(getEventListeners(controller.signal, "abort").length, 0); client.close();
});

test("bounded reconnect obtains a fresh HTTP ticket per attempt and stops after the configured admission failures", async () => {
  let tickets = 0;
  const client = createPerformanceClient(options(async input => { assert.equal(new URL(String(input)).pathname, "/api/realtime/ticket"); tickets++; return Response.json({ error: "Controlled admission rejection." }, { status: 429, headers: { "Retry-After": "0" } }); }));
  try { await client.authenticatePrepared({ mode: "local-owned-server-api", async prepare() { return { response: new Response(null, { headers: { "Set-Cookie": "session=fictional-cookie; Path=/" } }), userId: actor, sessionId: randomUUID() }; } }); await assert.rejects(client.reconnect("http://127.0.0.1:3101", { maxAttempts: 3, initialDelayMs: 1, random: () => 0 }), PerformanceClientError); assert.equal(tickets, 3); assert.equal(client.diagnostics().reconnectAttempts, 3); }
  finally { client.close(); }
});

test("an aborted long idle request retains partial evidence without claiming its configured duration or database correctness", async () => {
  const controller = new AbortController(); controller.abort(); let databaseCalls = 0;
  const config = parsePerformanceConfig(["--scenario", "idle", "--users", "2", "--connection-seconds", "900", "--messages-per-second", "0"]);
  const clients = new Map([0, 1].map(index => { const client = createPerformanceClient({ ...options(async () => { throw new Error("No HTTP request is expected."); }), userId: String(index), signal: controller.signal }); return [client.userId, client] as const; }));
  const context = { config, signal: controller.signal, abort: (error: Error) => controller.abort(error), async databaseSample() { databaseCalls++; return { active: 0, idle: 0, total: 0, lockWaits: 0 }; } } as unknown as PerformanceContext;
  const metrics = new PerformanceMetrics(), cohort = { clients, actors: [], pairs: [], metrics, setup: { durationMs: 0, authentication: "cancelled-pure-test", metrics: {} }, typingStarts: new Map<string, number>(), close() {} };
  try { const result = await runMixedPerformance(context, cohort); assert.equal(result.partial, true); assert.equal(result.successful, false); assert.equal(result.correctnessVerification, "NOT VERIFIED"); assert.equal(result.configuredSteadySeconds, 900); assert(result.measuredSteadySeconds < 1); assert.equal(result.completedMessagesPerSecond, null); assert.equal(databaseCalls, 0); }
  finally { for (const client of clients.values()) client.close(); }
});
