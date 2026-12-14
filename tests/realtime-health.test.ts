import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { handleHealthRequest } from "../realtime/src/health.js";
import { startHarness, testTimeout } from "./realtime-helpers.js";

test("GET /health is public JSON with only operational information", { timeout: testTimeout }, async (t) => {
  const { url } = await startHarness(t);
  const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2_000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  const health = await response.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(health).sort(), ["status", "service", "timestamp", "uptime"].sort());
  assert.equal(health.status, "ok");
  assert.equal(health.service, "tutorseekers-realtime");
  assert.equal(typeof health.uptime, "number");
  assert(Number(health.uptime) >= 0);
  assert.equal(typeof health.timestamp, "string");
  assert(Number.isFinite(Date.parse(String(health.timestamp))));
});

test("unknown routes and unsupported health methods return HTTP 404", { timeout: testTimeout }, async (t) => {
  const { url } = await startHarness(t);
  for (const [path, method] of [["/", "GET"], ["/not-a-route", "GET"], ["/health", "POST"]]) {
    const response = await fetch(`${url}${path}`, { method, signal: AbortSignal.timeout(2_000) });
    assert.equal(response.status, 404);
    await response.text();
  }
});

test("health reports HTTP 503 when a shutdown-state request is already being handled", { timeout: testTimeout }, async (t) => {
  const server = createServer((request, response) => handleHealthRequest(request, response, true));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: AbortSignal.timeout(2_000) });
  const address = server.address();
  assert(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/health`, { signal: AbortSignal.timeout(2_000) });
  assert.equal(response.status, 503);
  const health = await response.json() as { status: string };
  assert.equal(health.status, "shutting_down");
});
