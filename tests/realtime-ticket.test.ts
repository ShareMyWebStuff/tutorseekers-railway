import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthOptions } from "../src/lib/auth-options";
import { isAccountRole, roleLabels } from "../shared/account-roles";
import { loadTicketIssuanceConfig, loadTicketWebOrigins } from "../shared/server/realtime-auth-config";
import { createRealtimeTicket, generateRealtimeTicket, hashRealtimeTicket, isRealtimeTicket } from "../shared/server/realtime-ticket";
import { createRealtimeTicketHandler } from "../src/lib/realtime-ticket-handler";
import type { TicketSession } from "../src/lib/realtime-ticket-handler";
import type { TicketIdentity, TicketIssueResult } from "../src/lib/realtime-ticket-store";

const origin = "http://localhost:3000";
const expiresAt = new Date("2030-01-01T00:00:00.000Z");
type Dependencies = Parameters<typeof createRealtimeTicketHandler>[0];

function harness(overrides: Partial<Dependencies> = {}) {
  const generated = createRealtimeTicket();
  const identities: TicketIdentity[] = [];
  const requests: Request[] = [];
  const session: TicketSession = { session: { id: "trusted-session", expiresAt }, user: { id: "trusted-user" } };
  const handler = createRealtimeTicketHandler({
    trustedOrigins: [origin],
    getSession: async (request) => { requests.push(request); return session; },
    issueTicket: async (identity) => {
      identities.push(identity);
      return { kind: "issued", ticket: generated.ticket, expiresAt };
    },
    ...overrides,
  });
  const request = (headers: Record<string, string> = { Origin: origin }, body?: string) => handler(new Request(`${origin}/api/realtime/ticket`, {
    method: "POST", headers, ...(body === undefined ? {} : { body }),
  }));
  return { generated, identities, requests, request, handler };
}

test("realtime tickets use 32 random bytes with canonical base64url and SHA-256 hashes", () => {
  const seen = new Set<string>();
  for (let index = 0; index < 100; index++) {
    const { ticket, ticketHash } = createRealtimeTicket();
    assert.equal(ticket.length, 43);
    assert.equal(Buffer.from(ticket, "base64url").length, 32);
    assert.equal(isRealtimeTicket(ticket), true);
    assert.match(ticketHash, /^[a-f0-9]{64}$/);
    assert.equal(hashRealtimeTicket(ticket), ticketHash);
    assert.equal(ticketHash, createHash("sha256").update(ticket).digest("hex"));
    assert.notEqual(ticketHash, ticket);
    assert.equal(seen.has(ticket), false);
    seen.add(ticket);
  }
  assert.equal(isRealtimeTicket(generateRealtimeTicket()), true);
});

for (const value of [undefined, null, "", 42, {}, [], "a".repeat(42), "a".repeat(44), "a".repeat(43), `${"A".repeat(42)}=`, "+".repeat(43), "_".repeat(43)]) {
  test(`ticket input validation rejects ${typeof value === "string" ? JSON.stringify(value) : String(value)}`, () => {
    assert.equal(isRealtimeTicket(value), false);
  });
}

test("ticket issuance configuration is bounded and does not echo invalid values", () => {
  assert.deepEqual(loadTicketIssuanceConfig({}), { ttlSeconds: 60, rateLimitPerMinute: 30 });
  assert.deepEqual(loadTicketIssuanceConfig({ REALTIME_TICKET_TTL_SECONDS: "5", REALTIME_TICKET_RATE_LIMIT_PER_MINUTE: "300" }), { ttlSeconds: 5, rateLimitPerMinute: 300 });
  for (const [key, values] of Object.entries({
    REALTIME_TICKET_TTL_SECONDS: ["", "4", "301", "6.5", "secret-value"],
    REALTIME_TICKET_RATE_LIMIT_PER_MINUTE: ["", "0", "301", "3e1", "secret-value"],
  })) {
    for (const value of values) {
      assert.throws(() => loadTicketIssuanceConfig({ [key]: value }), (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, new RegExp(key));
        assert.doesNotMatch(error.message, /secret-value/);
        return true;
      });
    }
  }
});

test("ticket web trust comes only from a validated Better Auth origin", () => {
  assert.deepEqual(loadTicketWebOrigins({ BETTER_AUTH_URL: `${origin}/` }), [origin]);
  for (const value of [undefined, "", "*", "https://*.example.test", "https://name:secret@example.test", "http:///example.test", "https://example.test/path", "https://example.test?query=1", "https://example.test#fragment"]) {
    assert.throws(() => loadTicketWebOrigins({ BETTER_AUTH_URL: value }));
  }
  assert.throws(() => loadTicketWebOrigins({ REALTIME_ALLOWED_ORIGINS: origin }));
});

test("shared account roles retain every existing label and reject unsupported values", () => {
  assert.deepEqual(roleLabels, { admin: "Admin", student: "Student", tutor: "Tutor", parent_guardian: "Parent / Guardian" });
  for (const role of Object.keys(roleLabels)) assert(isAccountRole(role));
  for (const role of ["pending", "ADMIN", "user", "__proto__", undefined, 5]) assert.equal(isAccountRole(role), false);
});

test("authenticated issuance returns only a ticket and expiry with no-store headers", async () => {
  const state = harness();
  const response = await state.request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("pragma"), "no-cache");
  assert.deepEqual(await response.json(), { ticket: state.generated.ticket, expiresAt: expiresAt.toISOString() });
  assert.deepEqual(state.identities, [{ userId: "trusted-user", sessionId: "trusted-session" }]);
});

test("an unauthenticated visitor cannot issue a ticket", async () => {
  const state = harness({ getSession: async () => null });
  const response = await state.request();
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(state.identities, []);
});

for (const rejectedOrigin of [undefined, "null", "https://untrusted.example", "http://localhost:3000.untrusted.example", `${origin}/`]) {
  test(`ticket issuance rejects origin ${rejectedOrigin ?? "missing"} before authentication`, async () => {
    const state = harness();
    const response = await state.request(rejectedOrigin === undefined ? {} : { Origin: rejectedOrigin });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(state.requests.length, 0);
    assert.equal(state.identities.length, 0);
  });
}

test("cross-site fetch metadata is rejected despite a forged Origin", async () => {
  const state = harness();
  assert.equal((await state.request({ Origin: origin, "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal(state.requests.length, 0);
});

test("request body and spoofed identity fields cannot override the authenticated member", async () => {
  const state = harness();
  const response = await state.request({ Origin: origin, "Content-Type": "application/json" }, JSON.stringify({
    userId: "victim", sessionId: "victim-session", role: "admin", ticket: "client-ticket",
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(state.identities, [{ userId: "trusted-user", sessionId: "trusted-session" }]);
  assert.equal(state.requests[0].bodyUsed, false);
});

for (const [result, status] of [
  [{ kind: "invalid" }, 401],
  [{ kind: "forbidden" }, 403],
  [{ kind: "rate_limited", retryAfter: 37 }, 429],
] as const) {
  test(`database issuance outcome ${result.kind} returns generic HTTP ${status}`, async () => {
    const state = harness({ issueTicket: async () => result });
    const response = await state.request();
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    if (result.kind === "rate_limited") assert.equal(response.headers.get("retry-after"), "37");
    assert.doesNotMatch(await response.text(), /trusted-user|trusted-session|ticketHash|password|stack/);
  });
}

test("auth and database failures fail closed without exposing exception details", async () => {
  for (const overrides of [
    { getSession: async () => { throw new Error("private-session-token"); } },
    { issueTicket: async (): Promise<TicketIssueResult> => { throw new Error("postgresql://private-password@database"); } },
  ]) {
    const state = harness(overrides);
    const response = await state.request();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.doesNotMatch(await response.text(), /private|postgresql|database|stack/);
  }
});

test("legitimate multiple tabs can obtain independent single-use tickets", async () => {
  const tickets: string[] = [];
  const state = harness({ issueTicket: async () => {
    const ticket = generateRealtimeTicket();
    tickets.push(ticket);
    return { kind: "issued", ticket, expiresAt };
  } });
  const responses = await Promise.all(Array.from({ length: 4 }, () => state.request()));
  assert(responses.every((response) => response.status === 200));
  assert.equal(new Set(tickets).size, 4);
});

test("ticket handler only accepts POST", async () => {
  const state = harness();
  const response = await state.handler(new Request(`${origin}/api/realtime/ticket`, { headers: { Origin: origin } }));
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
  assert.equal(state.requests.length, 0);
});

test("the real Better Auth cookie session supplies ticket identity without exposing its token", async () => {
  const rows: Record<string, Record<string, unknown>[]> = { user: [], session: [], account: [], verification: [], rateLimit: [] };
  const auth = betterAuth({
    ...createAuthOptions({ database: memoryAdapter(rows), baseURL: origin, secret: randomBytes(32).toString("hex") }),
    logger: { disabled: true }, telemetry: { enabled: false },
  });
  const registration = await auth.handler(new Request(`${origin}/api/auth/sign-up/email`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Ticket Test", email: "ticket-member@example.test", password: "test-password-that-is-long-enough" }),
  }));
  assert.equal(registration.status, 200);
  const cookies = registration.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
  assert(cookies);
  const identities: TicketIdentity[] = [];
  const handler = createRealtimeTicketHandler({
    trustedOrigins: [origin],
    getSession: (request) => auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true } }),
    issueTicket: async (identity) => {
      identities.push(identity);
      return { kind: "issued", ticket: generateRealtimeTicket(), expiresAt };
    },
  });
  const response = await handler(new Request(`${origin}/api/realtime/ticket`, { method: "POST", headers: { Origin: origin, Cookie: cookies } }));
  assert.equal(response.status, 200);
  assert.deepEqual(identities, [{ userId: rows.user[0].id, sessionId: rows.session[0].id }]);
  const body = await response.text();
  assert(!body.includes(String(rows.session[0].token)));
  assert(!body.includes(String(rows.user[0].id)));
  await auth.handler(new Request(`${origin}/api/auth/sign-out`, { method: "POST", headers: { Origin: origin, Cookie: cookies } }));
  const revoked = await handler(new Request(`${origin}/api/realtime/ticket`, { method: "POST", headers: { Origin: origin, Cookie: cookies } }));
  assert.equal(revoked.status, 401);
  assert.equal(identities.length, 1);
});
