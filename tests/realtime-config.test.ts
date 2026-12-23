import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRealtimeConfig as loadSourceConfig } from "../realtime/src/config.js";

const databaseUrl = "postgresql://test:test@127.0.0.1:5432/realtime_unit_test";
function loadRealtimeConfig(environment: Readonly<Record<string, string | undefined>> = {}) {
  return loadSourceConfig({ DATABASE_URL: databaseUrl, ...environment });
}

test("realtime development configuration has safe defaults without Better Auth secrets", () => {
  const config = loadRealtimeConfig({});
  assert.equal(config.nodeEnv, "development");
  assert.equal(config.port, 3001);
  assert.deepEqual(config.allowedOrigins, ["http://localhost:3000"]);
  assert.equal(config.logLevel, "info");
  assert.equal(config.databaseUrl, databaseUrl);
  assert.equal(config.dbPoolMax, 5);
  assert.equal(config.authTimeoutMs, 5_000);
  assert.equal(config.sessionCheckIntervalSeconds, 60);
  assert.equal(config.listenerDatabaseUrl, databaseUrl);
  assert.equal(config.listenerConnectTimeoutMs, 5_000);
  assert.equal(config.listenerRetryMaxMs, 30_000);
  assert.equal(config.eventConcurrency, 4);
  assert.equal(config.eventQueueMax, 1_000);
});

test("group subscription metrics require explicit opt-in on realtime", () => {
  for (const value of [undefined, "false", "TRUE", "1"]) {
    assert(!loadRealtimeConfig({ OPERATIONAL_METRICS_ENABLED: value }).roomMetricsEnabled);
  }
  assert.equal(loadRealtimeConfig({ OPERATIONAL_METRICS_ENABLED: "true" }).roomMetricsEnabled, true);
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

test("a direct listener can use another host or principal for the same application database", () => {
  const direct = "postgresql://listener:private-password@direct.example/realtime_unit_test";
  assert.equal(loadRealtimeConfig({ REALTIME_LISTENER_DATABASE_URL: direct }).listenerDatabaseUrl, direct);
});

for (const value of ["", "not-a-url", "https://localhost/realtime_unit_test", "postgresql://localhost/other_database", "postgresql://localhost/realtime_unit_test?database=other_database", "postgresql://localhost/realtime_unit_test?database=realtime_unit_test&database=other_database"]) {
  test("a separate listener URL must name the same PostgreSQL database without echoing credentials", () => {
    assert.throws(() => loadRealtimeConfig({ REALTIME_LISTENER_DATABASE_URL: value }), (error: unknown) => error instanceof Error && /REALTIME_LISTENER_DATABASE_URL/.test(error.message) && !error.message.includes("private-password"));
  });
}

for (const [name, property, minimum, maximum] of [
  ["REALTIME_LISTENER_CONNECT_TIMEOUT_MS", "listenerConnectTimeoutMs", 250, 15_000],
  ["REALTIME_LISTENER_RETRY_MAX_MS", "listenerRetryMaxMs", 1_000, 60_000],
  ["REALTIME_EVENT_CONCURRENCY", "eventConcurrency", 1, 8],
  ["REALTIME_EVENT_QUEUE_MAX", "eventQueueMax", 1, 10_000],
] as const) {
  test(`notification configuration validates ${name} bounds`, () => {
    assert.equal(loadRealtimeConfig({ [name]: String(minimum) })[property], minimum);
    assert.equal(loadRealtimeConfig({ [name]: String(maximum) })[property], maximum);
    for (const value of ["", "0", "-1", String(minimum - 1), String(maximum + 1), "1.5", "1e2", "private-value"]) {
      assert.throws(() => loadRealtimeConfig({ [name]: value }), (error: unknown) => error instanceof Error && error.message.includes(name) && !error.message.includes("private-value"));
    }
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

for (const value of [undefined, "", "not-a-url", "https://database.example/test", "postgresql://localhost", "postgresql:///test", "postgresql://user:private-password@localhost/test database"]) {
  test(`realtime requires a valid database URL (${value === undefined ? "missing" : value === "" ? "empty" : "malformed"})`, () => {
    assert.throws(() => loadSourceConfig({ DATABASE_URL: value }), (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /DATABASE_URL/);
      assert.doesNotMatch(error.message, /private-password/);
      return true;
    });
  });
}

for (const [name, minimum, maximum] of [
  ["REALTIME_DB_POOL_MAX", 1, 20],
  ["REALTIME_AUTH_TIMEOUT_MS", 250, 15_000],
  ["REALTIME_SESSION_CHECK_INTERVAL_SECONDS", 1, 300],
] as const) {
  test(`realtime validates numeric limits for ${name}`, () => {
    const low = loadRealtimeConfig({ [name]: String(minimum) });
    const high = loadRealtimeConfig({ [name]: String(maximum) });
    const property = name === "REALTIME_DB_POOL_MAX" ? "dbPoolMax" : name === "REALTIME_AUTH_TIMEOUT_MS" ? "authTimeoutMs" : "sessionCheckIntervalSeconds";
    assert.equal(low[property], minimum);
    assert.equal(high[property], maximum);
    for (const value of ["", "0", "-1", String(minimum - 1), String(maximum + 1), "1.5", "1e2", "private-value"]) {
      assert.throws(() => loadRealtimeConfig({ [name]: value }), (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, new RegExp(name));
        assert.doesNotMatch(error.message, /private-value/);
        return true;
      });
    }
  });
}
