-- Tutor operations remain distinct from administrator creation requests and
-- HTTP budgets. Protected actor identities survive account deletion; neither
-- a UUID nor a stored request grants current tutor authority.
CREATE TABLE chat_room_tutor_create_request (
  "actorIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "requestId" uuid NOT NULL,
  payload jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(payload)='object'),
  "roomId" uuid NOT NULL UNIQUE REFERENCES chat_room(id),
  "createdAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY ("actorIdentityId","requestId")
);

CREATE TABLE chat_room_tutor_rate_limit (
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('tutor-read','tutor-write')),
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount">0),
  PRIMARY KEY ("userId",action)
);

-- No realtime, push, email or PUBLIC grant is introduced.
REVOKE ALL ON chat_room_tutor_create_request,chat_room_tutor_rate_limit FROM PUBLIC;
