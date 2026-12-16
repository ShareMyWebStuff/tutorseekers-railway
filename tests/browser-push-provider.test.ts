import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { generateRequestDetails, generateVAPIDKeys } from "web-push";
import { createControlledPushProvider } from "./push-test-provider.js";

const subject = "https://example.test/push-contact";
const payload = () => ({ version: 1 as const, type: "message" as const, notificationId: randomUUID(), subscriptionGeneration: randomUUID(), plural: false });

test("controlled push receiver verifies real maintained-library ciphertext and VAPID without HTTP", async () => {
  const keys = generateVAPIDKeys(); const provider = createControlledPushProvider(keys.publicKey, subject);
  const subscription = provider.createReceiver(); const data = payload();
  const request = generateRequestDetails(subscription, JSON.stringify(data), { vapidDetails: { ...keys, subject }, contentEncoding: "aes128gcm", TTL: 60 });
  assert.equal((await provider.send(request, new AbortController().signal)).statusCode, 201);
  assert.deepEqual(provider.deliveries()[0].payload, data);
  const diagnostics = provider.diagnostics();
  assert.equal(diagnostics.encryptedVerified, 1); assert.equal(diagnostics.vapidVerified, 1);
  assert.equal(diagnostics.externalNetworkRequests, 0); assert.equal(diagnostics.maximumActive, 1);
  assert.equal(diagnostics.active, 0); provider.close();
});

test("controlled push receiver rejects a different VAPID identity before accepting delivery", async () => {
  const keys = generateVAPIDKeys(); const foreign = generateVAPIDKeys(); const provider = createControlledPushProvider(keys.publicKey, subject);
  const request = generateRequestDetails(provider.createReceiver(), JSON.stringify(payload()), { vapidDetails: { ...foreign, subject }, contentEncoding: "aes128gcm" });
  await assert.rejects(provider.send(request, new AbortController().signal), /configured VAPID key/);
  assert.equal(provider.diagnostics().accepted, 0); assert.equal(provider.diagnostics().active, 0); provider.close();
});

test("controlled push responses retain exact retry headers and only minimal decoded payloads", async () => {
  const keys = generateVAPIDKeys(); const provider = createControlledPushProvider(keys.publicKey, subject, { retainPayloads: 1 });
  const request = generateRequestDetails(provider.createReceiver(), JSON.stringify(payload()), { vapidDetails: { ...keys, subject }, contentEncoding: "aes128gcm" });
  provider.queue({ statusCode: 429, retryAfter: "2" }, { statusCode: 503 }, { statusCode: 410 }, { statusCode: 201 });
  assert.deepEqual(await provider.send(request, new AbortController().signal), { statusCode: 429, retryAfter: "2" });
  for (const status of [503, 410, 201]) assert.equal((await provider.send(request, new AbortController().signal)).statusCode, status);
  assert.equal(provider.deliveries().length, 1); assert.equal(provider.diagnostics().requests, 4);
  assert.equal(provider.diagnostics().encryptedVerified, 4); assert.equal(provider.diagnostics().accepted, 1); provider.close();
});

test("controlled held dispatch aborts and releases its physical sender ownership", async () => {
  const keys = generateVAPIDKeys(); const provider = createControlledPushProvider(keys.publicKey, subject);
  const request = generateRequestDetails(provider.createReceiver(), JSON.stringify(payload()), { vapidDetails: { ...keys, subject }, contentEncoding: "aes128gcm" });
  provider.holdNext(); const controller = new AbortController();
  const sending = provider.send(request, controller.signal); controller.abort();
  await assert.rejects(sending, { name: "AbortError" });
  assert.equal(provider.diagnostics().active, 0); assert.equal(provider.diagnostics().aborted, 1);
  provider.close();
});
