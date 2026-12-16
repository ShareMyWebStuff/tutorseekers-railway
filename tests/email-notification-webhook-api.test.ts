import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createEmailWebhookHandler } from "../src/lib/email-notifications/webhook-api.js";
import { createEmailWebhookVerifier, type VerifiedEmailWebhook } from "../shared/server/email-webhook.js";

const endpoint = "https://email-api.example.test/api/notifications/email/webhook";
const secret = `whsec_${Buffer.from("TS-RT-013-fictional-webhook-HTTP-test-key").toString("base64")}`;
const privateCanary = "PRIVATE-fictional-recipient-and-provider-detail@example.test";
function signed(type = "email.bounced", data: Record<string, unknown> = { email_id: "provider-message-013", bounce: { type: "Permanent" }, to: [privateCanary], subject: "PRIVATE fictional subject" }) {
  const eventId = `msg_${randomUUID()}`, timestamp = String(Math.floor(Date.now() / 1000));
  const raw = JSON.stringify({ type, created_at: new Date().toISOString(), data });
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${eventId}.${timestamp}.${raw}`).digest("base64");
  return { raw, eventId, headers: new Headers({ "content-type": "application/json", "svix-id": eventId, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` }) };
}
function fixture() {
  const recorded: VerifiedEmailWebhook[] = []; let verifyCalls = 0, failure: Error | undefined;
  const verify = createEmailWebhookVerifier(secret);
  const handler = createEmailWebhookHandler({
    verify(raw, headers) { verifyCalls++; return verify(raw, headers); },
    store: { async recordWebhook(event) { recorded.push(event); if (failure) throw failure; return { duplicate: recorded.length > 1, matched: true }; } },
  });
  return { handler, recorded, get verifyCalls() { return verifyCalls; }, fail(error: Error) { failure = error; } };
}
const jsonRequest = (event: ReturnType<typeof signed>) => new Request(endpoint, { method: "POST", headers: event.headers, body: event.raw });
function streamRequest(headers: Headers, stream: ReadableStream<Uint8Array>) {
  return new Request(endpoint, Object.assign({ method: "POST", headers, body: stream }, { duplex: "half" }));
}
function privateResponse(response: Response) {
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
}

for (const kind of ["bounced", "complained"] as const) test(`a valid official-SDK-signed ${kind} passes only its three-field identity contract to storage`, async (t) => {
  let network = 0;
  t.mock.method(globalThis, "fetch", async () => { network++; throw new Error("No webhook verification request may use the network."); });
  const f = fixture(), event = signed(`email.${kind}`, { email_id: "provider-message-013", bounce: { type: "Permanent" }, to: [privateCanary], from: "other-account@example.test", subject: "PRIVATE fictional subject", userId: "not-account-authority" });
  const response = await f.handler(jsonRequest(event));
  assert.equal(response.status, 200); privateResponse(response); assert.deepEqual(await response.json(), { accepted: true });
  assert.equal(f.verifyCalls, 1); assert.equal(network, 0);
  assert.deepEqual(f.recorded, [{ eventId: event.eventId, providerMessageId: "provider-message-013", kind }]);
  assert.deepEqual(Object.keys(f.recorded[0]).sort(), ["eventId", "kind", "providerMessageId"]);
  assert(!JSON.stringify(f.recorded).includes(privateCanary));
});

test("temporary bounces and unrelated verified events are acknowledged without suppression storage", async () => {
  const f = fixture();
  for (const event of [signed("email.bounced", { email_id: "provider-message-soft", bounce: { type: "Temporary" }, to: [privateCanary] }), signed("email.delivered", { email_id: "provider-message-delivered", to: [privateCanary] })]) {
    const response = await f.handler(jsonRequest(event)); assert.equal(response.status, 200); assert.deepEqual(await response.json(), { accepted: true });
  }
  assert.equal(f.verifyCalls, 2); assert.equal(f.recorded.length, 0);
});

test("repeated signed event delivery keeps the stable event identifier and accepts a store duplicate result", async () => {
  const f = fixture(), event = signed();
  for (let delivery = 0; delivery < 2; delivery++) {
    const response = await f.handler(jsonRequest(event)); assert.equal(response.status, 200); assert.deepEqual(await response.json(), { accepted: true });
  }
  assert.equal(f.recorded.length, 2); assert.deepEqual(f.recorded[0], f.recorded[1]);
});

for (const invalid of ["missing", "invalid", "tampered"] as const) test(`${invalid} signature material is rejected before any webhook database work`, async () => {
  const f = fixture(), event = signed();
  if (invalid === "missing") event.headers.delete("svix-signature");
  if (invalid === "invalid") event.headers.set("svix-signature", "v1,invalid");
  if (invalid === "tampered") event.raw += "\n";
  const response = await f.handler(jsonRequest(event)); assert.equal(response.status, 401); privateResponse(response);
  const body = await response.text(); assert(!body.includes(privateCanary)); assert(!body.includes("PRIVATE fictional"));
  assert.equal(f.recorded.length, 0); assert.equal(f.verifyCalls, invalid === "missing" ? 0 : 1);
});

test("unsupported method and content type fail before signature verification or storage", async () => {
  const f = fixture(), event = signed();
  const wrongMethod = await f.handler(new Request(endpoint, { method: "GET", headers: event.headers }));
  assert.equal(wrongMethod.status, 405); privateResponse(wrongMethod);
  event.headers.set("content-type", "text/plain");
  const wrongType = await f.handler(jsonRequest(event)); assert.equal(wrongType.status, 415); privateResponse(wrongType);
  assert.equal(f.verifyCalls, 0); assert.equal(f.recorded.length, 0);
});

test("declared over-limit webhook bodies are rejected before reading or verifying them", async () => {
  const f = fixture(), event = signed(); event.headers.set("content-length", "65537");
  const response = await f.handler(jsonRequest(event)); assert.equal(response.status, 413); privateResponse(response);
  assert.equal(f.verifyCalls, 0); assert.equal(f.recorded.length, 0);
});

test("actual streaming bytes cannot bypass the webhook limit with a smaller declared content length", async () => {
  const f = fixture(), event = signed(); event.headers.set("content-length", "65536"); let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(33_000)); controller.enqueue(new Uint8Array(33_000)); }, cancel() { cancelled = true; } });
  const response = await f.handler(streamRequest(event.headers, stream));
  assert.equal(response.status, 413); assert(cancelled); privateResponse(response);
  assert.equal(f.verifyCalls, 0); assert.equal(f.recorded.length, 0);
});

test("malformed UTF-8 is rejected before the official verifier or webhook storage sees altered text", async () => {
  const f = fixture(), event = signed();
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([0xc3, 0x28])); controller.close(); } });
  const response = await f.handler(streamRequest(event.headers, stream)); assert.equal(response.status, 400); privateResponse(response);
  assert.equal(f.verifyCalls, 0); assert.equal(f.recorded.length, 0);
});

test("a held webhook stream expires at the body deadline and cancels without signature or database work", { timeout: 10_000 }, async () => {
  const f = fixture(), event = signed(); let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const response = await f.handler(streamRequest(event.headers, stream));
  assert.equal(response.status, 408); assert(cancelled); privateResponse(response);
  assert.equal(f.verifyCalls, 0); assert.equal(f.recorded.length, 0);
});

test("database errors containing private canaries produce a generic 503 without response or console disclosure", async (t) => {
  const consoleOutput: unknown[][] = [];
  for (const method of ["error", "warn", "info", "log"] as const) t.mock.method(console, method, (...values: unknown[]) => { consoleOutput.push(values); });
  const f = fixture(), event = signed(); f.fail(new Error(`Private SQL/credential/provider payload: ${privateCanary}`));
  const response = await f.handler(jsonRequest(event)); assert.equal(response.status, 503); privateResponse(response);
  assert.deepEqual(await response.json(), { error: "Email event temporarily unavailable." });
  assert.equal(f.verifyCalls, 1); assert.equal(f.recorded.length, 1); assert.deepEqual(consoleOutput, []);
});
