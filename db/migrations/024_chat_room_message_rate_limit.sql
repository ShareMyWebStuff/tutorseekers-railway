-- HTTP group history and sending need independent durable budgets across web
-- instances. No message storage, read state or notification tables change.
CREATE TABLE chat_room_message_rate_limit (
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('message-read','message-send')),
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount">0),
  PRIMARY KEY ("userId",action)
);
REVOKE ALL ON chat_room_message_rate_limit FROM PUBLIC;
