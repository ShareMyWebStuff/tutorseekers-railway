-- Transactional migration: build during a controlled write-maintenance window.
-- The expression must match the parameterised search query exactly.
CREATE INDEX chat_room_message_search_gin ON chat_room_message
USING gin (to_tsvector('simple'::regconfig,body));

-- Search and bounded context navigation share one independent account budget.
CREATE TABLE chat_room_search_rate_limit (
  "userId" text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount">0)
);
REVOKE ALL ON chat_room_search_rate_limit FROM PUBLIC;
