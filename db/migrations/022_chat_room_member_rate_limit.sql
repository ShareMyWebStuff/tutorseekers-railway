-- The member join/leave HTTP budget must survive process restarts and remain
-- independent of administrator, tutor-management and private-message budgets.
CREATE TABLE chat_room_member_rate_limit (
  "userId" text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount">0)
);
REVOKE ALL ON chat_room_member_rate_limit FROM PUBLIC;
