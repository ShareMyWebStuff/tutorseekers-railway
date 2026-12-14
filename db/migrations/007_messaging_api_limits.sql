-- Fixed per-member/action rows, not a growing history of request windows.
-- No messaging eligibility is granted and existing records are unchanged.
CREATE TABLE messaging_api_rate_limit (
  "userId" text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('browse','recipients','create','send','read','archive')),
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount" > 0),
  PRIMARY KEY ("userId", action)
);
