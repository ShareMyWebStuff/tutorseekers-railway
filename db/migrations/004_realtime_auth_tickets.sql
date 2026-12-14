-- Additive authentication infrastructure. Existing accounts and sessions remain
-- unchanged; session deletion removes its tickets and issuance counters.
CREATE TABLE "realtime_auth_ticket" (
  "ticketHash" text PRIMARY KEY CHECK ("ticketHash" ~ '^[a-f0-9]{64}$'),
  "sessionId" text NOT NULL REFERENCES "session" ("id") ON DELETE CASCADE,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" timestamptz NOT NULL,
  CONSTRAINT "realtime_auth_ticket_expiry_check" CHECK ("expiresAt" > "createdAt")
);

CREATE INDEX "realtime_auth_ticket_expiresAt_idx" ON "realtime_auth_ticket" ("expiresAt");
CREATE INDEX "realtime_auth_ticket_sessionId_idx" ON "realtime_auth_ticket" ("sessionId");

-- The counter survives successful redemption, so consuming tickets cannot
-- bypass issuance limits. One bounded fixed window is stored per session.
CREATE TABLE "realtime_ticket_rate_limit" (
  "sessionId" text PRIMARY KEY REFERENCES "session" ("id") ON DELETE CASCADE,
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount" > 0)
);

CREATE INDEX "realtime_ticket_rate_limit_windowExpiresAt_idx"
  ON "realtime_ticket_rate_limit" ("windowExpiresAt");
