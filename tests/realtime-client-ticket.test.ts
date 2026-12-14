import assert from "node:assert/strict";
import { test } from "node:test";
import { requestRealtimeTicket } from "../src/lib/realtime/ticket.js";
import { RealtimeClientError } from "../src/lib/realtime/errors.js";
import { expectedSessionHeader, expectedUserHeader } from "../shared/realtime/ticket-format.js";
import { deferred, randomTicket } from "./realtime-client-helpers.js";

const now = 1_800_000_000_000;
const identity = { userId: "trusted-member", sessionId: "trusted-session", expiresAt: now + 3_600_000 };

test("the ticket client sends only a same-origin uncached POST and internal identity consistency headers", async () => {
  const ticket = randomTicket();
  let called = false;
  const response = await requestRealtimeTicket(identity, undefined, { now: () => now, fetch: async (input, init) => {
    called = true;
    assert.equal(input, "/api/realtime/ticket");
    assert.equal(init?.method, "POST");
    assert.equal(init?.credentials, "same-origin");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.body, undefined);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get(expectedUserHeader), identity.userId);
    assert.equal(headers.get(expectedSessionHeader), identity.sessionId);
    assert.equal(headers.has("authorization"), false);
    assert(init?.signal);
    return Response.json({ ticket, expiresAt: new Date(now + 60_000).toISOString() });
  } });
  assert.equal(called, true);
  assert.deepEqual(response, { ticket, expiresAt: now + 60_000 });
});

for (const [index, payload] of [
  null, {}, { ticket: "" },
  { ticket: "x".repeat(43), expiresAt: "invalid" },
  { ticket: "A".repeat(43), expiresAt: new Date(now).toISOString() },
  { ticket: "A".repeat(43), expiresAt: new Date(now - 1).toISOString() },
  { ticket: "A".repeat(43), expiresAt: now + 60_000 },
  { ticket: "A".repeat(42) + "B", expiresAt: new Date(now + 60_000).toISOString() },
  { ticket: "A".repeat(42) + "=", expiresAt: new Date(now + 60_000).toISOString() },
  { ticket: "A".repeat(42), expiresAt: new Date(now + 60_000).toISOString() },
  { ticket: "A".repeat(44), expiresAt: new Date(now + 60_000).toISOString() },
].entries()) {
  test(`the ticket client rejects malformed, missing or expired response case ${index + 1}`, async () => {
    await assert.rejects(requestRealtimeTicket(identity, undefined, { now: () => now, fetch: async () => Response.json(payload) }), (error: unknown) => error instanceof RealtimeClientError && error.code === "AUTH_INVALID");
  });
}

for (const [status, code] of [[401, "AUTH_REQUIRED"], [403, "FORBIDDEN"], [429, "RATE_LIMITED"], [503, "AUTH_UNAVAILABLE"], [500, "AUTH_UNAVAILABLE"]] as const) {
  test(`ticket HTTP ${status} produces a sanitized ${code} error`, async () => {
    await assert.rejects(requestRealtimeTicket(identity, undefined, { now: () => now, fetch: async () => new Response("private database exception and token", { status, headers: { "Retry-After": "7" } }) }), (error: unknown) => {
      assert(error instanceof RealtimeClientError);
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /private|database|token/);
      if (status === 429 || status === 503 || status === 500) assert.equal(error.retryAfterMs, 7_000);
      return true;
    });
  });
}

test("ticket cancellation forwards an abort signal and cannot return an obsolete response", async () => {
  const cancellation = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const request = requestRealtimeTicket(identity, cancellation.signal, { fetch: async (_input, init) => {
    requestSignal = init?.signal ?? undefined;
    cancellation.abort();
    return Response.json({ ticket: randomTicket(), expiresAt: new Date(Date.now() + 60_000).toISOString() });
  } });
  await assert.rejects(request);
  assert.equal(requestSignal?.aborted, true);
});

test("ticket requests enforce a bounded timeout and sanitize network errors", async () => {
  await assert.rejects(requestRealtimeTicket(identity, undefined, { timeoutMs: 10, fetch: async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("private network state")), { once: true });
  }) }), (error: unknown) => error instanceof RealtimeClientError && error.code === "TIMEOUT");
  await assert.rejects(requestRealtimeTicket(identity, undefined, { fetch: async () => { throw new Error("secret proxy credentials"); } }), (error: unknown) => error instanceof RealtimeClientError && error.code === "AUTH_UNAVAILABLE" && !error.message.includes("secret"));
});

for (const phase of ["fetch", "response body"] as const) {
  for (const interruption of ["timeout", "cancellation"] as const) {
    test(`ticket ${interruption} settles even when the ${phase} ignores its abort signal`, async () => {
      const blocked = deferred<void>();
      const started = deferred<void>();
      const cancellation = new AbortController();
      let signal: AbortSignal | undefined;
      const payload = { ticket: randomTicket(), expiresAt: new Date(now + 60_000).toISOString() };
      const response = Response.json(payload);
      if (phase === "response body") response.json = async () => { started.resolve(); await blocked.promise; return payload; };
      const request = requestRealtimeTicket(identity, cancellation.signal, {
        now: () => now,
        timeoutMs: interruption === "timeout" ? 10 : 5_000,
        fetch: async (_input, init) => {
          signal = init?.signal ?? undefined;
          if (phase === "fetch") { started.resolve(); await blocked.promise; }
          return response;
        },
      });
      const outcome = request.then(() => ({ kind: "resolved" as const }), (error: unknown) => ({ kind: "rejected" as const, error }));
      await started.promise;
      if (interruption === "cancellation") cancellation.abort();
      let guard: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          outcome,
          new Promise<{ kind: "pending" }>((resolve) => { guard = setTimeout(() => resolve({ kind: "pending" }), 250); }),
        ]);
        assert.equal(result.kind, "rejected", "The public request must settle without waiting for an aborted fetch or body reader to cooperate");
        assert(result.kind === "rejected" && result.error instanceof RealtimeClientError);
        assert.equal(result.error.code, interruption === "timeout" ? "TIMEOUT" : "NETWORK_ERROR");
        assert.equal(signal?.aborted, true);
      } finally {
        if (guard !== undefined) clearTimeout(guard);
        blocked.resolve();
        await outcome;
      }
    });
  }
}
