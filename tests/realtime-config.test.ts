import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRealtimeConfig } from "../realtime/src/config.js";

test("realtime development configuration has safe defaults without database or auth secrets", () => {
  const config = loadRealtimeConfig({});
  assert.equal(config.nodeEnv, "development");
  assert.equal(config.port, 3001);
  assert.deepEqual(config.allowedOrigins, ["http://localhost:3000"]);
  assert.equal(config.logLevel, "info");
});

test("realtime accepts an explicit development port and log level", () => {
  const config = loadRealtimeConfig({ NODE_ENV: "development", REALTIME_PORT: "3011", REALTIME_LOG_LEVEL: "debug" });
  assert.equal(config.port, 3011);
  assert.equal(config.logLevel, "debug");
});

test("Railway PORT takes precedence over REALTIME_PORT", () => {
  assert.equal(loadRealtimeConfig({ PORT: "8080", REALTIME_PORT: "3001" }).port, 8080);
});

for (const port of ["0", "-1", "65536", "3.1", "3e3", "3001abc", "NaN", "3000"]) {
  test(`realtime rejects invalid or conflicting local port ${port}`, () => {
    assert.throws(() => loadRealtimeConfig({ REALTIME_PORT: port }), /port/i);
    assert.throws(() => loadRealtimeConfig({ PORT: port }), /port/i);
  });
}

test("realtime accepts comma-separated exact origins", () => {
  const config = loadRealtimeConfig({ REALTIME_ALLOWED_ORIGINS: "http://localhost:3000, https://tutorseekers.example" });
  assert.deepEqual(config.allowedOrigins, ["http://localhost:3000", "https://tutorseekers.example"]);
});

for (const origin of ["*", "https://*.example.com", "null", "not-a-url", "ftp://example.com", "http:///example.com", "https://user:secret@example.com", "https://example.com/path", "https://example.com/.", "https://example.com?query=yes", "https://example.com#fragment", "https://example.com,,http://localhost:3000"]) {
  test(`realtime rejects malformed or unsafe allowed origin ${origin}`, () => {
    assert.throws(() => loadRealtimeConfig({ REALTIME_ALLOWED_ORIGINS: origin }), /origin/i);
  });
}

test("production requires explicit origins and a port", () => {
  assert.throws(() => loadRealtimeConfig({ NODE_ENV: "production" }), /port|origin/i);
  assert.throws(() => loadRealtimeConfig({ NODE_ENV: "production", PORT: "8080" }), /origin/i);
  assert.throws(() => loadRealtimeConfig({ NODE_ENV: "production", REALTIME_ALLOWED_ORIGINS: "https://tutorseekers.example" }), /port/i);
  const config = loadRealtimeConfig({ NODE_ENV: "production", PORT: "8080", REALTIME_ALLOWED_ORIGINS: "https://tutorseekers.example" });
  assert.equal(config.port, 8080);
  assert.deepEqual(config.allowedOrigins, ["https://tutorseekers.example"]);
});

test("production never permits wildcard origins", () => {
  assert.throws(() => loadRealtimeConfig({ NODE_ENV: "production", PORT: "8080", REALTIME_ALLOWED_ORIGINS: "*" }), /origin/i);
});

test("an independently deployed production service may use Railway PORT 3000", () => {
  const config = loadRealtimeConfig({ NODE_ENV: "production", PORT: "3000", REALTIME_ALLOWED_ORIGINS: "https://tutorseekers.example" });
  assert.equal(config.port, 3000);
});

for (const variable of ["PORT", "REALTIME_PORT", "REALTIME_ALLOWED_ORIGINS", "REALTIME_LOG_LEVEL", "NODE_ENV"]) {
  test(`realtime rejects an explicitly empty ${variable}`, () => {
    assert.throws(() => loadRealtimeConfig({ [variable]: "" }));
  });
}

test("realtime rejects invalid runtime mode and log level without echoing supplied secrets", () => {
  assert.throws(() => loadRealtimeConfig({ NODE_ENV: "invalid" }), /NODE_ENV/);
  assert.throws(() => loadRealtimeConfig({ REALTIME_LOG_LEVEL: "invalid" }), /REALTIME_LOG_LEVEL/);
  assert.throws(() => loadRealtimeConfig({ REALTIME_ALLOWED_ORIGINS: "https://user:private-token@example.com" }), (error: unknown) => {
    assert(error instanceof Error);
    assert.doesNotMatch(error.message, /private-token/);
    return true;
  });
});
