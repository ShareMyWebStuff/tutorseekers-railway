-- Durable, actor-scoped creation deduplication. The request and canonical
-- configuration are recorded in the same transaction as the room and audit.
-- Protected messaging identities survive account deletion; UUIDs are never a
-- source of administrator authority.
CREATE TABLE chat_room_admin_create_request (
  "actorIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "requestId" uuid NOT NULL,
  payload jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(payload)='object'),
  "roomId" uuid NOT NULL UNIQUE REFERENCES chat_room(id),
  "createdAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY ("actorIdentityId","requestId")
);

-- Administrator HTTP budgets are independent of member messaging budgets.
CREATE TABLE chat_room_admin_rate_limit (
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('admin-read','admin-write')),
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount">0),
  PRIMARY KEY ("userId",action)
);

-- No realtime/worker grant or new privileged function is introduced.
REVOKE ALL ON chat_room_admin_create_request,chat_room_admin_rate_limit FROM PUBLIC;
