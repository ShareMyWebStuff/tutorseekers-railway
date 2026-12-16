import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { createLogEmailProvider, createResendEmailProvider, type EmailProviderLogger, type EmailRequest } from "../shared/server/email-provider.js";
import { renderMessageNotificationEmail } from "../shared/server/email-template.js";
import { createEmailWebhookVerifier, EmailWebhookVerificationError, verifyEmailWebhook } from "../shared/server/email-webhook.js";

const origin = "https://email-tests.example.test";
const apiKey = "re_NON_PRODUCTION_CAPTURE_ONLY";
const request = (): EmailRequest => ({ to: "fictional-recipient@example.test", from: "TutorSeekers <notifications@example.test>", ...renderMessageNotificationEmail(origin), idempotencyKey: `message-email/${randomUUID()}` });
const permitted = async () => true;
const response = (status: number, body: unknown, headers?: HeadersInit) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
function environment(t: TestContext, name: string, value: string | undefined) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}
function logger() {
  const records: { event: string; fields?: Readonly<Record<string, unknown>> }[] = [];
  const value: EmailProviderLogger = { info(event, fields) { records.push({ event, fields }); }, warn(event, fields) { records.push({ event, fields }); } };
  return { value, records };
}

test("the responsive HTML and text template have fixed generic content and only trusted fixed destinations", () => {
  const rendered = renderMessageNotificationEmail(origin), document = new JSDOM(rendered.html).window.document;
  assert.equal(rendered.subject, "You have unread messages on TutorSeekers");
  assert.deepEqual(Object.keys(rendered).sort(), ["html", "subject", "text"]);
  assert.equal(document.documentElement.lang, "en");
  assert(document.querySelector('meta[name="viewport"]'));
  assert.deepEqual([...document.querySelectorAll("a")].map((link) => link.href), [`${origin}/messages`, `${origin}/account?returnTo=notifications#notifications-heading`]);
  const image = document.querySelector("img")!;
  assert.equal(image.src, `${origin}/tutorseekers-logo.png`); assert.equal(image.alt, "TutorSeekers");
  assert.equal(document.querySelectorAll("img").length, 1); assert.equal(document.querySelectorAll("script,form,iframe").length, 0);
  assert([...document.querySelectorAll("table")].every((table) => table.getAttribute("role") === "presentation"));
  for (const colour of ["#0B2B42", "#FFB81C", "#FFD28A", "#FCF9F4"]) assert(rendered.html.includes(colour));
  assert(rendered.text.includes(`${origin}/messages`));
  assert(rendered.text.includes(`${origin}/account?returnTo=notifications#notifications-heading`));
  assert(!/tracking|pixel|conversationId|sender|student|<script/i.test(rendered.html));
  document.defaultView?.close();
});

for (const invalid of ["javascript:alert(1)", "http://public.example.test", "https://operator:secret@example.test", "https://example.test/other", "https://example.test/?target=evil", "https://example.test/#fragment"]) {
  test(`email template rejects untrusted application-origin shape ${new URL(invalid).protocol}`, () => {
    assert.throws(() => renderMessageNotificationEmail(invalid), /Invalid email application origin/);
  });
}
test("loopback development uses fixed absolute links without changing the configured origin", () => {
  const rendered = renderMessageNotificationEmail("http://localhost:3000/");
  assert(rendered.text.includes("http://localhost:3000/messages"));
  assert(!rendered.html.includes("https://email-tests.example.test"));
});

test("the actual maintained SDK sends one private recipient and a stable idempotency header only to fixed Resend HTTPS", async (t) => {
  environment(t, "RESEND_BASE_URL", "http://127.0.0.1:1/leak"); environment(t, "RESEND_DEBUG", undefined);
  const sent: { url: string; options: RequestInit }[] = [], id = randomUUID(), input = request();
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, options: RequestInit) => { sent.push({ url: String(url), options }); return response(200, { id }); });
  const provider = createResendEmailProvider({ apiKey });
  assert.deepEqual(await provider.send(input, new AbortController().signal, permitted), { kind: "accepted", providerMessageId: id });
  assert.deepEqual(await provider.send(input, new AbortController().signal, permitted), { kind: "accepted", providerMessageId: id });
  assert.equal(sent.length, 2);
  for (const observed of sent) {
    assert.equal(observed.url, "https://api.resend.com/emails"); assert.equal(observed.options.method, "POST");
    const headers = new Headers(observed.options.headers);
    assert.equal(headers.get("Idempotency-Key"), input.idempotencyKey);
    assert.equal(headers.get("Authorization"), `Bearer ${apiKey}`);
    const body: unknown = JSON.parse(String(observed.options.body)); assert(body && typeof body === "object");
    assert.deepEqual(Object.keys(body).sort(), ["from", "html", "subject", "text", "to"]);
    assert.deepEqual(body, { from: input.from, to: [input.to], html: input.html, subject: input.subject, text: input.text });
  }
});

const failures = [
  { status: 429, name: "rate_limit_exceeded", expected: { kind: "retry", category: "rate_limit", retryAfter: "90" } },
  { status: 503, name: "internal_server_error", expected: { kind: "retry", category: "temporary", retryAfter: "90" } },
  { status: 401, name: "validation_error", expected: { kind: "retry", category: "configuration", retryAfter: "90" } },
  { status: 403, name: "validation_error", expected: { kind: "retry", category: "configuration", retryAfter: "90" } },
  { status: 422, name: "validation_error", expected: { kind: "failed", category: "permanent" } },
  { status: 409, name: "concurrent_idempotent_requests", expected: { kind: "retry", category: "temporary", retryAfter: "90" } },
  { status: 409, name: "invalid_idempotent_request", expected: { kind: "failed", category: "configuration" } },
] as const;
for (const failure of failures) test(`Resend ${failure.status}/${failure.name} receives a safe bounded category without raw error leakage`, async (t) => {
  environment(t, "RESEND_DEBUG", undefined); const log = logger();
  const privateError = "fictional-recipient@example.test private provider detail";
  t.mock.method(globalThis, "fetch", async () => response(failure.status, { name: failure.name, statusCode: failure.status, message: privateError }, { "retry-after": "90" }));
  const result = await createResendEmailProvider({ apiKey, logger: log.value }).send(request(), new AbortController().signal, permitted);
  assert.deepEqual(result, failure.expected);
  const recorded = JSON.stringify(log.records);
  assert(!recorded.includes(privateError)); assert(!recorded.includes(apiKey)); assert(!recorded.includes("fictional-recipient"));
});

test("malformed provider bodies and unavailable networking remain temporary and reveal no provider payload", async (t) => {
  environment(t, "RESEND_DEBUG", undefined); const log = logger(); let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { if (++calls === 1) return new Response("sensitive provider body", { status: 502 }); throw new Error("private network detail"); });
  const provider = createResendEmailProvider({ apiKey, logger: log.value });
  for (let index = 0; index < 2; index++) assert.deepEqual(await provider.send(request(), new AbortController().signal, permitted), { kind: "retry", category: "temporary" });
  assert(!/sensitive|private network/.test(JSON.stringify(log.records)));
});

test("a caller deadline aborts an actual SDK request even when the controlled transport never resolves", async (t) => {
  environment(t, "RESEND_DEBUG", undefined);
  let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; }); const controller = new AbortController();
  let actualSignal: AbortSignal | null | undefined;
  t.mock.method(globalThis, "fetch", (_url: string, options: RequestInit) => { actualSignal = options.signal; entered(); return new Promise<Response>(() => undefined); });
  const sending = createResendEmailProvider({ apiKey }).send(request(), controller.signal, permitted);
  await started; controller.abort();
  assert.deepEqual(await sending, { kind: "retry", category: "temporary" });
  assert.equal(actualSignal, controller.signal); assert(controller.signal.aborted);
});

test("withdrawn or unavailable final authority cannot start a provider request", async (t) => {
  environment(t, "RESEND_DEBUG", undefined); let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; return response(200, { id: randomUUID() }); });
  const provider = createResendEmailProvider({ apiKey });
  assert.deepEqual(await provider.send(request(), new AbortController().signal, async () => false), { kind: "cancelled" });
  assert.deepEqual(await provider.send(request(), new AbortController().signal, async () => { throw new Error("private SQL"); }), { kind: "retry", category: "temporary" });
  assert.equal(requests, 0);
});

test("an aborted or indefinitely held final-authority check releases without sending", async (t) => {
  environment(t, "RESEND_DEBUG", undefined); let requests = 0, checks = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; return response(200, { id: randomUUID() }); });
  const provider = createResendEmailProvider({ apiKey }), already = new AbortController(); already.abort();
  assert.deepEqual(await provider.send(request(), already.signal, async () => { checks++; return true; }), { kind: "retry", category: "temporary" });
  const controller = new AbortController(); let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const sending = provider.send(request(), controller.signal, () => { checks++; entered(); return new Promise<boolean>(() => undefined); });
  await started; controller.abort(); assert.deepEqual(await sending, { kind: "retry", category: "temporary" });
  assert.equal(checks, 1); assert.equal(requests, 0);
});

test("invalid recipient, header injection and missing stable key fail before transport", async (t) => {
  environment(t, "RESEND_DEBUG", undefined); let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; return response(200, { id: randomUUID() }); });
  const provider = createResendEmailProvider({ apiKey });
  for (const input of [{ ...request(), to: "not-an-address" }, { ...request(), to: "invalid\u0000@example.test" }, { ...request(), from: "sender@example.test\r\nBcc: other@example.test" }, { ...request(), idempotencyKey: "" }, { ...request(), html: "", text: "" }]) assert.deepEqual(await provider.send(input, new AbortController().signal, permitted), { kind: "failed", category: "permanent" });
  assert.equal(requests, 0);
});

test("SDK debug configuration fails closed without mutating the surrounding process", (t) => {
  environment(t, "RESEND_DEBUG", "true");
  assert.throws(() => createResendEmailProvider({ apiKey }), /Invalid optional email provider configuration/);
  assert.equal(process.env.RESEND_DEBUG, "true");
});

test("local logging captures only aggregate metadata and never reports real delivery", async () => {
  const log = logger(), input = request(), provider = createLogEmailProvider({ logger: log.value });
  assert.deepEqual(await provider.send(input, new AbortController().signal, permitted), { kind: "captured" });
  assert.deepEqual(log.records, [{ event: "email_notification_captured", fields: { count: 1, delivered: false } }]);
  for (const privateValue of [input.to, input.from, input.html, input.text, input.idempotencyKey]) assert(!JSON.stringify(log.records).includes(privateValue));
});

test("logging failure cannot discard a known accepted provider identifier or change a local capture result", async (t) => {
  environment(t, "RESEND_DEBUG", undefined); const id = randomUUID();
  const broken: EmailProviderLogger = { info() { throw new Error("broken log"); }, warn() { throw new Error("broken log"); } };
  t.mock.method(globalThis, "fetch", async () => response(200, { id }));
  assert.deepEqual(await createResendEmailProvider({ apiKey, logger: broken }).send(request(), new AbortController().signal, permitted), { kind: "accepted", providerMessageId: id });
  assert.deepEqual(await createLogEmailProvider({ logger: broken }).send(request(), new AbortController().signal, permitted), { kind: "captured" });
});

const webhookSecret = `whsec_${Buffer.from("TS-RT-013-non-production-webhook-fixture-key").toString("base64")}`;
function signedEvent(type = "email.bounced", data: Record<string, unknown> = { email_id: "provider-mail-1", bounce: { type: "Permanent" }, to: ["untrusted-payload@example.test"] }, ageSeconds = 0) {
  const raw = JSON.stringify({ type, created_at: new Date().toISOString(), data });
  const eventId = `msg_${randomUUID()}`, timestamp = String(Math.floor(Date.now() / 1000) + ageSeconds);
  const signature = createHmac("sha256", Buffer.from(webhookSecret.slice(6), "base64")).update(`${eventId}.${timestamp}.${raw}`).digest("base64");
  return { raw, headers: new Headers({ "svix-id": eventId, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` }), eventId };
}

test("official SDK verifies a permanent bounce and exposes only event/provider identifiers and classification", () => {
  const event = signedEvent();
  const decoded = verifyEmailWebhook(event.raw, event.headers, webhookSecret);
  assert.deepEqual(decoded, { eventId: event.eventId, providerMessageId: "provider-mail-1", kind: "bounced" });
  assert.deepEqual(verifyEmailWebhook(event.raw, event.headers, webhookSecret), decoded);
  assert(!JSON.stringify(decoded).includes("untrusted-payload@example.test"));
});

test("official signed complaints classify separately while temporary and unrelated events never suppress", () => {
  const verify = createEmailWebhookVerifier(webhookSecret);
  const complaint = signedEvent("email.complained", { email_id: "provider-mail-2", to: ["irrelevant@example.test"] });
  assert.deepEqual(verify(complaint.raw, complaint.headers), { eventId: complaint.eventId, providerMessageId: "provider-mail-2", kind: "complained" });
  for (const event of [signedEvent("email.bounced", { email_id: "provider-mail-3", bounce: { type: "Temporary" } }), signedEvent("email.delivered", { email_id: "provider-mail-4" })]) assert.equal(verify(event.raw, event.headers), null);
});

for (const manipulation of ["missing", "invalid", "body", "old", "future"] as const) test(`official signature verification rejects ${manipulation} webhook material without leaking its payload`, () => {
  const event = signedEvent("email.complained", { email_id: "provider-mail-2", to: ["private@example.test"] }, manipulation === "old" ? -600 : manipulation === "future" ? 600 : 0);
  if (manipulation === "missing") event.headers.delete("svix-signature");
  if (manipulation === "invalid") event.headers.set("svix-signature", "v1,INVALID");
  const raw = manipulation === "body" ? `${event.raw} ` : event.raw;
  assert.throws(() => verifyEmailWebhook(raw, event.headers, webhookSecret), (error: unknown) => error instanceof EmailWebhookVerificationError && error.message === "Invalid email webhook.");
});

test("verified events still require bounded opaque identifiers and bounded raw input", () => {
  const invalid = signedEvent("email.complained", { email_id: "provider/mail/private@example.test" });
  assert.throws(() => verifyEmailWebhook(invalid.raw, invalid.headers, webhookSecret), EmailWebhookVerificationError);
  assert.throws(() => verifyEmailWebhook("x".repeat(65_537), invalid.headers, webhookSecret), EmailWebhookVerificationError);
});
