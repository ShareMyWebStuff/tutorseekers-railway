import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthOptions } from "../src/lib/auth-options";
import { accountEntryPath, accountReturnDestination } from "../shared/auth-return";

// These tests simulate Google's token/profile responses, not a real Google login.
// Every request still goes through Better Auth's actual HTTP handler, database
// adapter, OAuth state/cookie validation, linking logic and application hooks.
const origin = "http://localhost:3000";
const password = "a-test-password-that-is-long-enough";
type Row = Record<string, unknown>;
type Identity = { id: string; email: string; verified?: boolean };
type CookieJar = Map<string, string>;
type MemberSession = { session: { id: string }; user: { id: string; role: string; email: string } };

async function createHarness(googleEnabled = true) {
  const db: Record<string, Row[]> = { user: [], session: [], account: [], verification: [], rateLimit: [] };
  const options = createAuthOptions({
    database: memoryAdapter(db),
    baseURL: origin,
    secret: randomBytes(32).toString("hex"),
    ...(googleEnabled ? { google: { clientId: "test-client.apps.googleusercontent.com", clientSecret: "simulated-google-secret" } } : {}),
  });
  const auth = betterAuth({ ...options, logger: { disabled: true }, telemetry: { enabled: false } });
  const context = await auth.$context;
  const codes = new Map<string, { identity: Identity; challenge: string }>();
  const exchanges: string[] = [];
  if (googleEnabled) {
    const provider = context.socialProviders.find((item) => typeof item !== "function" && item.id === "google");
    assert(provider && typeof provider !== "function");
    provider.validateAuthorizationCode = async ({ code, codeVerifier, redirectURI }) => {
      const grant = codes.get(code);
      if (!grant) throw new Error("Invalid simulated authorization code");
      assert.equal(redirectURI, `${origin}/api/auth/callback/google`);
      assert(codeVerifier, "PKCE verifier must reach the token exchange");
      assert.equal(createHash("sha256").update(codeVerifier).digest("base64url"), grant.challenge);
      codes.delete(code);
      exchanges.push(code);
      return { accessToken: JSON.stringify(grant.identity), scopes: ["openid", "email", "profile"] };
    };
    provider.getUserInfo = async ({ accessToken }) => {
      assert(accessToken);
      const identity = JSON.parse(accessToken) as Identity;
      return {
        user: { name: "Google Member", email: identity.email, emailVerified: identity.verified ?? true },
        // Google's installed accountSubject resolver reads the immutable sub
        // from raw provider data; mapped local user attributes contain no id.
        data: { sub: identity.id, email: identity.email, email_verified: identity.verified ?? true },
      };
    };
  }

  async function request(path: string, jar: CookieJar = new Map(), body?: unknown, extraHeaders?: HeadersInit) {
    const headers = new Headers(extraHeaders);
    headers.set("cookie", [...jar].map(([key, value]) => `${key}=${value}`).join("; "));
    if (body !== undefined) {
      headers.set("content-type", "application/json");
      if (!headers.has("origin")) headers.set("origin", origin);
    }
    const response = await auth.handler(new Request(`${origin}/api/auth${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";", 1)[0];
      const index = pair.indexOf("=");
      const key = pair.slice(0, index);
      if (/max-age=0/i.test(cookie)) jar.delete(key);
      else jar.set(key, pair.slice(index + 1));
    }
    return response;
  }

  async function start(jar: CookieJar, overrides: Row = {}, path = "/sign-in/social") {
    const response = await request(path, jar, {
      provider: "google", callbackURL: "/account", errorCallbackURL: "/account",
      ...overrides,
    });
    assert.equal(response.status, 200, await response.clone().text());
    const data = await response.json() as { url: string };
    const url = new URL(data.url);
    assert.equal(url.origin, "https://accounts.google.com");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert(url.searchParams.get("code_challenge"));
    assert(url.searchParams.get("state"));
    return url;
  }

  async function finish(url: URL, jar: CookieJar, identity: Identity, error?: string) {
    const code = randomUUID();
    codes.set(code, { identity, challenge: url.searchParams.get("code_challenge")! });
    const params = new URLSearchParams({ state: url.searchParams.get("state")! });
    if (error) params.set("error", error);
    else params.set("code", code);
    return request(`/callback/google?${params}`, jar);
  }

  async function emailRegister(jar: CookieJar, email: string, overrides: Row = {}) {
    const response = await request("/sign-up/email", jar, { email, password, name: "Email Member", ...overrides });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<{ user: { id: string; role: string } }>;
  }

  async function existingEmailMember(jar: CookieJar, email: string, savedRole = "tutor") {
    const member = await emailRegister(jar, email);
    // Model established memberships created before Tutor became the public
    // default. Only this privileged fixture can assign their saved roles.
    if (savedRole !== "tutor") await context.internalAdapter.updateUser(member.user.id, { role: savedRole });
    return member;
  }

  async function session(jar: CookieJar) {
    const response = await request("/get-session", jar);
    assert.equal(response.status, 200);
    return response.json() as Promise<MemberSession | null>;
  }

  return { auth, db, context, request, start, finish, emailRegister, existingEmailMember, session, exchanges };
}

function errorCode(response: Response) {
  assert.equal(response.status, 302);
  const location = response.headers.get("location");
  assert(location);
  const url = new URL(location, origin);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, "/account");
  return url.searchParams.get("error");
}

function assertSuccess(response: Response) {
  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get("location")!, origin).pathname, "/account");
  assert.equal(new URL(response.headers.get("location")!, origin).searchParams.get("error"), null);
}

async function assertAPIError(response: Response, status: number, code?: string) {
  assert.equal(response.status, status, await response.clone().text());
  if (code) assert.equal((await response.json()).code, code);
}

test("one Google authentication creates a Tutor and automatically signs in", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  const identity = { id: "new-google", email: "new-google@example.test" };
  assertSuccess(await harness.finish(await harness.start(jar), jar, identity));
  assert.equal(harness.db.user.length, 1);
  assert.equal(harness.db.user[0].role, "tutor");
  assert.equal(harness.db.user[0].name, "Google Member");
  assert.equal(harness.db.user[0].emailVerified, true);
  assert.equal(harness.db.account[0].accountId, identity.id);
  const signedIn = await harness.session(jar);
  assert.equal(signedIn?.user.id, harness.db.user[0].id);
  assert.equal(signedIn?.user.role, "tutor");
  assert.equal(harness.exchanges.length, 1);
  assert.equal((await harness.request("/list-accounts", jar)).status, 200);
});

for (const target of ["messages", "notifications", "chat-rooms"] as const) {
  test(`Google authentication preserves the fixed ${target} return destination through real OAuth state`, async () => {
    const harness = await createHarness(), jar: CookieJar = new Map();
    const url = await harness.start(jar, { callbackURL: accountReturnDestination(target), errorCallbackURL: accountEntryPath(false, target) });
    const response = await harness.finish(url, jar, { id: `notification-${target}`, email: `notification-${target}@example.test` });
    assert.equal(response.status, 302);
    assert.equal(new URL(response.headers.get("location")!, origin).href, new URL(accountReturnDestination(target), origin).href);
    assert.equal((await harness.session(jar))?.user.role, "tutor");
    assert.equal(harness.exchanges.length, 1);
  });
}

test("a cancelled Google notification sign-in preserves its allowlisted retry destination", async () => {
  const harness = await createHarness(), jar: CookieJar = new Map();
  const url = await harness.start(jar, { callbackURL: accountReturnDestination("messages"), errorCallbackURL: accountEntryPath(false, "messages") });
  const response = await harness.finish(url, jar, { id: "notification-cancelled", email: "notification-cancelled@example.test" }, "access_denied");
  assert.equal(response.status, 302);
  const destination = new URL(response.headers.get("location")!, origin);
  assert.equal(destination.origin, origin); assert.equal(destination.pathname, "/account"); assert.equal(destination.searchParams.get("returnTo"), "messages");
  assert.equal(await harness.session(jar), null); assert.equal(harness.db.user.length, 0);
});

test("email registration creates a Tutor and automatically signs in without another step", async () => {
  const harness = await createHarness(false);
  const jar: CookieJar = new Map();
  const email = "new-email@example.test";
  const member = await harness.emailRegister(jar, email);
  assert.equal(member.user.role, "tutor");
  const signedIn = await harness.session(jar);
  assert.equal(signedIn?.user.id, member.user.id);
  assert.equal(signedIn?.user.role, "tutor");
  assert.equal(harness.db.user[0].role, "tutor");
  assert.equal((await harness.request("/update-user", jar, { name: "Updated Tutor" })).status, 200);
  assert.equal(harness.db.user[0].name, "Updated Tutor");
  assert.equal((await harness.request("/list-sessions", jar)).status, 200);
  await harness.request("/sign-out", jar, {});
  assert.equal((await harness.request("/sign-in/email", jar, { email, password })).status, 200);
  assert.equal((await harness.session(jar))?.user.id, member.user.id);
  assert.equal((await harness.session(jar))?.user.role, "tutor");
});

test("email signup ignores legacy account type and nested role fields and always creates a Tutor", async () => {
  const harness = await createHarness(false);
  for (const [index, overrides] of [
    { accountType: "student" }, { accountType: "parent_guardian" }, { accountType: "admin" },
    { accountType: "pending" }, { accountType: null }, { accountType: { role: "admin" } },
    { additionalData: { accountType: "admin", role: "admin" } },
  ].entries()) {
    const jar: CookieJar = new Map();
    const member = await harness.emailRegister(jar, `spoof-email-${index}@example.test`, overrides);
    assert.equal(member.user.role, "tutor");
    assert.equal((await harness.session(jar))?.user.role, "tutor");
  }
  assert(harness.db.user.every((user) => user.role === "tutor"));
});

test("email signup rejects direct role assignment without creating a member", async () => {
  const harness = await createHarness(false);
  for (const role of ["student", "tutor", "parent_guardian", "admin"]) {
    const jar: CookieJar = new Map();
    await assertAPIError(await harness.request("/sign-up/email", jar, {
      email: `${role}@example.test`, password, name: "Forged Role", role,
    }), 400, "FIELD_NOT_ALLOWED");
    assert.equal(await harness.session(jar), null);
  }
  assert.equal(harness.db.user.length, 0);
  assert.equal(harness.db.account.length, 0);
});

test("Google signup ignores legacy account types, forged roles and client serverContext", async () => {
  const harness = await createHarness();
  for (const [index, accountType] of ["student", "parent_guardian", "admin", "pending"].entries()) {
    const jar: CookieJar = new Map();
    const url = await harness.start(jar, {
      requestSignUp: index % 2 === 0, role: "admin", accountType,
      additionalData: { accountType, role: "admin", serverContext: { accountType: "admin" }, callbackURL: "https://evil.example" },
    });
    assertSuccess(await harness.finish(url, jar, { id: `spoof-google-${index}`, email: `spoof-google-${index}@example.test` }));
    assert.equal((await harness.session(jar))?.user.role, "tutor");
  }
  assert(harness.db.user.every((user) => user.role === "tutor"));
});

test("removed onboarding endpoint cannot change the signed-in member or another account", async () => {
  const harness = await createHarness(false);
  const jar: CookieJar = new Map();
  const member = await harness.emailRegister(jar, "former-onboarding@example.test");
  const other = await harness.existingEmailMember(new Map(), "existing-admin@example.test", "admin");
  for (const cookies of [new Map<string, string>(), jar]) {
    await assertAPIError(await harness.request("/complete-onboarding", cookies, {
      accountType: "student", userId: other.user.id, role: "admin",
    }), 404);
  }
  assert.equal(harness.db.user.find((user) => user.id === member.user.id)?.role, "tutor");
  assert.equal(harness.db.user.find((user) => user.id === other.user.id)?.role, "admin");
});

test("returning email members retain established Student, Parent and Admin roles", async () => {
  const harness = await createHarness(false);
  for (const savedRole of ["student", "parent_guardian", "admin"]) {
    const jar: CookieJar = new Map();
    const email = `existing-${savedRole}@example.test`;
    const member = await harness.existingEmailMember(jar, email, savedRole);
    await harness.request("/sign-out", jar, {});
    assert.equal((await harness.request("/sign-in/email", jar, { email, password, accountType: "tutor" })).status, 200);
    assert.equal((await harness.session(jar))?.user.id, member.user.id);
    assert.equal((await harness.session(jar))?.user.role, savedRole);
  }
});

test("new Tutor accounts cannot grant themselves an Admin role", async () => {
  const harness = await createHarness(false);
  const jar: CookieJar = new Map();
  const member = await harness.emailRegister(jar, "no-admin@example.test");
  await assertAPIError(await harness.request("/update-user", jar, { role: "admin" }), 400, "FIELD_NOT_ALLOWED");
  await assertAPIError(await harness.request("/admin/set-role", jar, { userId: member.user.id, role: "admin" }), 403);
  assert.equal(harness.db.user[0].role, "tutor");
});

test("unknown email sign-in gives the same generic error as a wrong password and creates no member", async () => {
  const harness = await createHarness(false);
  const unknown = await harness.request("/sign-in/email", new Map(), { email: "unknown@example.test", password });
  await assertAPIError(unknown.clone(), 401, "INVALID_EMAIL_OR_PASSWORD");
  assert.equal(harness.db.user.length, 0);
  assert.equal(harness.db.session.length, 0);
  await harness.emailRegister(new Map(), "known@example.test");
  const incorrect = await harness.request("/sign-in/email", new Map(), { email: "known@example.test", password: "wrong-password" });
  assert.equal(incorrect.status, unknown.status);
  assert.equal((await incorrect.json()).code, (await unknown.json()).code);
  assert.equal(harness.db.user.length, 1);
});
test("returning Google members retain their ID and saved role despite legacy signup fields", async () => {
  const harness = await createHarness();
  const identity = { id: "existing-google", email: "existing@example.test" };
  const firstJar: CookieJar = new Map();
  assertSuccess(await harness.finish(await harness.start(firstJar), firstJar, identity));
  const userId = String(harness.db.user[0].id);
  for (const savedRole of ["tutor", "student", "parent_guardian", "admin"]) {
    await harness.context.internalAdapter.updateUser(userId, { role: savedRole });
    const jar: CookieJar = new Map();
    assertSuccess(await harness.finish(await harness.start(jar, { requestSignUp: true, additionalData: { accountType: "student" }, role: "student" }), jar, identity));
    assert.equal((await harness.session(jar))?.user.id, userId);
    assert.equal((await harness.session(jar))?.user.role, savedRole);
  }
  assert.equal(harness.db.user.length, 1);
  assert.equal(harness.db.account.length, 1);
  assert.equal(harness.db.account[0].accountId, identity.id);
});

test("same-email Google sign-in requires explicit linking and avoids duplicate users", async () => {
  const harness = await createHarness();
  const memberJar: CookieJar = new Map();
  const member = await harness.existingEmailMember(memberJar, "member@example.test", "tutor");
  const jar: CookieJar = new Map();
  assert.equal(errorCode(await harness.finish(await harness.start(jar), jar, { id: "same-email-google", email: "member@example.test" })), "account_not_linked");
  assert.equal(harness.db.user.length, 1);
  assert.equal(harness.db.user[0].id, member.user.id);
  assert.equal(harness.db.user[0].role, "tutor");
  assert.equal(harness.db.account.length, 1);
});

test("existing email/password member connects Google and retains ID, role and password access", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  const member = await harness.existingEmailMember(jar, "connect@example.test", "parent_guardian");
  const identity = { id: "connected-google", email: "connect@example.test" };
  assertSuccess(await harness.finish(await harness.start(jar, {}, "/link-social"), jar, identity));
  assert.equal(harness.db.user.length, 1);
  assert.equal(harness.db.account.length, 2);
  assert(harness.db.account.every((account) => account.userId === member.user.id));
  assert.equal((await harness.session(jar))?.user.role, "parent_guardian");
  const googleJar: CookieJar = new Map();
  assertSuccess(await harness.finish(await harness.start(googleJar), googleJar, identity));
  assert.equal((await harness.session(googleJar))?.user.id, member.user.id);
  const passwordJar: CookieJar = new Map();
  assert.equal((await harness.request("/sign-in/email", passwordJar, { email: identity.email, password })).status, 200);
  assert.equal((await harness.session(passwordJar))?.user.id, member.user.id);
});

test("Google linking rejects different email addresses", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  await harness.existingEmailMember(jar, "original@example.test", "tutor");
  const url = await harness.start(jar, {}, "/link-social");
  assert.equal(errorCode(await harness.finish(url, jar, { id: "wrong-email", email: "other@example.test" })), "email_does_not_match");
  assert.equal(harness.db.account.length, 1);
  assert.equal(harness.db.user[0].role, "tutor");
});

test("Google linking rejects unverified email and unauthenticated requests", async () => {
  const harness = await createHarness();
  assert.equal((await harness.request("/link-social", new Map(), { provider: "google", callbackURL: "/account" })).status, 401);
  const jar: CookieJar = new Map();
  await harness.existingEmailMember(jar, "unverified@example.test");
  const url = await harness.start(jar, {}, "/link-social");
  assert.equal(errorCode(await harness.finish(url, jar, { id: "unverified-google", email: "unverified@example.test", verified: false })), "unable_to_link_account");
  assert.equal(harness.db.account.length, 1);
});

test("a revoked session cannot complete a Google connection started before sign-out", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  await harness.existingEmailMember(jar, "revoked@example.test");
  const url = await harness.start(jar, {}, "/link-social");
  assert.equal((await harness.request("/sign-out", jar, {})).status, 200);
  assert.equal(errorCode(await harness.finish(url, jar, { id: "revoked-google", email: "revoked@example.test" })), "unable_to_link_account");
  assert.equal(harness.db.account.length, 1);
});

test("cancelled Google authentication consumes state and lets the member retry", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  const identity = { id: "cancelled-google", email: "cancelled@example.test" };
  assert.equal(errorCode(await harness.finish(await harness.start(jar), jar, identity, "access_denied")), "access_denied");
  assert.equal(harness.db.user.length, 0);
  assert.equal(harness.exchanges.length, 0);
  assertSuccess(await harness.finish(await harness.start(jar), jar, identity));
  assert.equal(harness.db.user[0].role, "tutor");
});

test("invalid state, missing state, missing cookie and replayed callbacks are rejected", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  const identity = { id: "state-google", email: "state@example.test" };
  const url = await harness.start(jar);
  assert.equal(errorCode(await harness.request("/callback/google?code=bogus", jar)), "state_not_found");
  assert.equal(errorCode(await harness.request("/callback/google?code=bogus&state=bogus", jar)), "state_mismatch");
  assert.equal(errorCode(await harness.finish(url, new Map(), identity)), "state_mismatch");
  const originalCookies = new Map(jar);
  assertSuccess(await harness.finish(url, jar, identity));
  assert.equal(errorCode(await harness.finish(url, originalCookies, identity)), "state_mismatch");
  assert.equal(harness.db.user.length, 1);
  assert.equal(harness.exchanges.length, 1);
});

test("expired OAuth state cannot create an account", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  const url = await harness.start(jar);
  const row = harness.db.verification[0];
  const state = JSON.parse(String(row.value));
  state.expiresAt = Date.now() - 60_000;
  row.value = JSON.stringify(state);
  row.expiresAt = new Date(Date.now() - 60_000);
  assert.equal(errorCode(await harness.finish(url, jar, { id: "expired-google", email: "expired@example.test" })), "state_mismatch");
  assert.equal(harness.db.user.length, 0);
  assert.equal(harness.exchanges.length, 0);
});

test("independent OAuth attempts retain their identities when completed in reverse order", async () => {
  const harness = await createHarness();
  const firstJar: CookieJar = new Map();
  const secondJar: CookieJar = new Map();
  const firstURL = await harness.start(firstJar);
  const secondURL = await harness.start(secondJar);
  assert.notEqual(firstURL.searchParams.get("state"), secondURL.searchParams.get("state"));
  assertSuccess(await harness.finish(secondURL, secondJar, { id: "parallel-second", email: "parallel-second@example.test" }));
  assertSuccess(await harness.finish(firstURL, firstJar, { id: "parallel-first", email: "parallel-first@example.test" }));
  assert.equal((await harness.session(firstJar))?.user.email, "parallel-first@example.test");
  assert.equal((await harness.session(firstJar))?.user.role, "tutor");
  assert.equal((await harness.session(secondJar))?.user.email, "parallel-second@example.test");
  assert.equal((await harness.session(secondJar))?.user.role, "tutor");
});

test("crossed attempt cookies cannot authenticate another attempt's identity", async () => {
  const harness = await createHarness();
  const firstJar: CookieJar = new Map();
  const secondJar: CookieJar = new Map();
  const firstURL = await harness.start(firstJar);
  await harness.start(secondJar);
  assert.equal(errorCode(await harness.finish(firstURL, secondJar, { id: "crossed-google", email: "crossed@example.test" })), "state_mismatch");
  assert.equal(harness.db.user.length, 0);
});

test("same-browser concurrent OAuth attempts fail safely when the state cookie is replaced", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  const firstURL = await harness.start(jar);
  const secondURL = await harness.start(jar);
  assert.equal(errorCode(await harness.finish(firstURL, jar, { id: "superseded", email: "superseded@example.test" })), "state_mismatch");
  assert.equal(harness.db.user.length, 0);
  assertSuccess(await harness.finish(secondURL, jar, { id: "latest", email: "latest@example.test" }));
  assert.equal(harness.db.user[0].role, "tutor");
});

test("verified direct ID-token authentication creates a Tutor despite spoofed account type", async () => {
  const harness = await createHarness();
  const provider = harness.context.socialProviders.find((item) => typeof item !== "function" && item.id === "google");
  assert(provider && typeof provider !== "function");
  provider.idToken = { verify: async () => true };
  const jar: CookieJar = new Map();
  const response = await harness.request("/sign-in/social", jar, {
    provider: "google", requestSignUp: true, role: "admin", additionalData: { accountType: "admin" }, callbackURL: "/account",
    idToken: { token: "simulated-verified-token", accessToken: JSON.stringify({ id: "token-google", email: "token@example.test" }) },
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(harness.db.user.length, 1);
  assert.equal(harness.db.user[0].role, "tutor");
  assert.equal((await harness.session(jar))?.user.role, "tutor");
  assert.equal(harness.exchanges.length, 0);
});

test("invalid token exchanges fail safely and allow a fresh OAuth attempt", async () => {
  const harness = await createHarness();
  const jar: CookieJar = new Map();
  const url = await harness.start(jar);
  assert.equal(errorCode(await harness.request(`/callback/google?state=${url.searchParams.get("state")}&code=invalid-code`, jar)), "invalid_code");
  assert.equal(harness.db.user.length, 0);
  assertSuccess(await harness.finish(await harness.start(jar), jar, { id: "retry-google", email: "retry@example.test" }));
  assert.equal(harness.db.user.length, 1);
  assert.equal(harness.db.user[0].role, "tutor");
});

test("untrusted origins and external callback URLs cannot start Google OAuth", async () => {
  const harness = await createHarness();
  for (const [headers, callbackURL] of [[{ origin: "https://evil.example" }, "/account"], [{ origin }, "https://evil.example/account"]] as const) {
    assert.equal((await harness.request("/sign-in/social", new Map(), { provider: "google", callbackURL }, headers)).status, 403);
  }
  assert.equal(harness.db.verification.length, 0);
});

test("email registration works without configured Google credentials", async () => {
  const harness = await createHarness(false);
  assert.equal(harness.context.socialProviders.length, 0);
  const jar: CookieJar = new Map();
  await harness.emailRegister(jar, "without-google@example.test");
  assert.equal((await harness.session(jar))?.user.role, "tutor");
});

