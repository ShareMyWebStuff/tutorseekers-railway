import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { RequestOptions, request as httpsRequest } from "node:https";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createPinnedPushSender, isPublicPushAddress, type EncryptedPushRequest } from "../shared/server/push-transport.js";

const details: EncryptedPushRequest = { endpoint: "https://fcm.googleapis.com/fcm/send/controlled-dns-test", method: "POST", headers: { TTL: 60 }, body: Buffer.from("controlled encrypted bytes") };
test("push outbound addresses reject private, loopback, link-local, metadata, mapped and reserved targets", () => {
  for (const address of ["127.0.0.1", "0.0.0.0", "10.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "ff00::1", "::ffff:127.0.0.1", "invalid"]) assert.equal(isPublicPushAddress(address), false, address);
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPublicPushAddress(address), true, address);
});
test("one unsafe DNS answer rejects the whole destination before authority or transport", async () => {
  let authority = 0;
  const sender = createPinnedPushSender({ resolve: async () => [{ address: "8.8.8.8", family: 4 }, { address: "169.254.169.254", family: 4 }] });
  await assert.rejects(sender(details, new AbortController().signal, async () => { authority++; return true; }), /destination unavailable/); assert.equal(authority, 0);
});
test("the contacted socket is pinned to validated DNS despite a later rebinding answer; redirects are not followed", async () => {
  let lookups = 0, transports = 0, authority = 0;
  const received = new PassThrough() as PassThrough & { statusCode: number; headers: { "retry-after": string; location: string } };
  received.statusCode = 302; received.headers = { "retry-after": "12", location: "http://169.254.169.254/credentials" };
  const request = ((url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    transports++; assert.equal(url.hostname, "fcm.googleapis.com"); assert.equal(options.servername, url.hostname); assert.equal(options.agent, false); assert.equal(authority, 1);
    const pinned = options.lookup as (host: string, options: object, callback: (error: Error | null, address: string, family: number) => void) => void;
    for (let repeat = 0; repeat < 2; repeat++) pinned(url.hostname, {}, (error, address, family) => { assert.equal(error, null); assert.equal(address, "8.8.8.8"); assert.equal(family, 4); });
    const result = new EventEmitter() as EventEmitter & { end(body: Buffer): void };
    result.end = (body) => { assert.equal(body, details.body); callback(received as unknown as IncomingMessage); };
    return result;
  }) as unknown as typeof httpsRequest;
  const sender = createPinnedPushSender({ resolve: async () => [{ address: ++lookups === 1 ? "8.8.8.8" : "127.0.0.1", family: 4 }], request });
  const result = await sender(details, new AbortController().signal, async () => { authority++; return true; });
  assert.equal(result.statusCode, 302); assert.equal(result.retryAfter, "12"); assert.equal(transports, 1); assert.equal(lookups, 1); assert(received.destroyed);
});
test("fresh denied authority after DNS resolution creates no provider request", async () => {
  let authority = 0;
  const sender = createPinnedPushSender({ resolve: async () => [{ address: "8.8.8.8", family: 4 }] });
  assert.deepEqual(await sender(details, new AbortController().signal, async () => { authority++; return false; }), { statusCode: 0 }); assert.equal(authority, 1);
});
test("a cancelled request and an arbitrary subscription destination never reach DNS", async () => {
  let dns = 0; const sender = createPinnedPushSender({ resolve: async () => { dns++; return []; } });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(sender(details, controller.signal));
  await assert.rejects(sender({ ...details, endpoint: "https://127.0.0.1/internal" }, new AbortController().signal)); assert.equal(dns, 0);
});
test("provider TTL is recomputed after DNS and the last authority query", async (t) => {
  let clock = Date.now(), ttl: string | number | undefined;
  t.mock.method(Date, "now", () => clock);
  const request = ((_url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    ttl = (options.headers as Record<string, string | number>).TTL;
    const response = new PassThrough() as PassThrough & { statusCode: number; headers: object }; response.statusCode = 201; response.headers = {};
    const value = new EventEmitter() as EventEmitter & { end(): void }; value.end = () => callback(response as unknown as IncomingMessage); return value;
  }) as unknown as typeof httpsRequest;
  const sender = createPinnedPushSender({ request, resolve: async () => { clock += 2000; return [{ address: "8.8.8.8", family: 4 }]; } });
  await sender(details, new AbortController().signal, async () => { clock += 3000; return true; }, clock + 60_000);
  assert.equal(ttl, 55);
});
