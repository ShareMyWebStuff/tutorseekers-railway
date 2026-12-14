-- Add only transient invalidation signals. Existing users, sessions, tickets
-- and roles are preserved. The migration runner supplies the application schema.
-- No SECURITY DEFINER or table data access is required by these trigger functions.
CREATE FUNCTION realtime_notify_session_revoked() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  event_payload text;
BEGIN
  event_payload := pg_catalog.json_build_object(
    'version', 1,
    'eventId', pg_catalog.gen_random_uuid()::text,
    'type', 'session.revoked',
    'occurredAt', pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'sessionId', OLD."id"
  )::text;
  -- Never make deletion of an unsupported legacy identifier fail because of
  -- PostgreSQL's notification limit. Such IDs cannot own authenticated rooms.
  IF pg_catalog.octet_length(event_payload) <= 2048 THEN
    PERFORM pg_catalog.pg_notify('tutorseekers_realtime', event_payload);
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER realtime_session_revoked
AFTER DELETE ON "session"
FOR EACH ROW EXECUTE FUNCTION realtime_notify_session_revoked();

CREATE FUNCTION realtime_notify_user_access_changed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  event_payload text;
BEGIN
  event_payload := pg_catalog.json_build_object(
    'version', 1,
    'eventId', pg_catalog.gen_random_uuid()::text,
    'type', 'user.access_changed',
    'occurredAt', pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'userId', NEW."id"
  )::text;
  IF pg_catalog.octet_length(event_payload) <= 2048 THEN
    PERFORM pg_catalog.pg_notify('tutorseekers_realtime', event_payload);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER realtime_user_access_changed
AFTER UPDATE OF "role", "banned", "banExpires" ON "user"
FOR EACH ROW
WHEN (OLD."role" IS DISTINCT FROM NEW."role"
   OR OLD."banned" IS DISTINCT FROM NEW."banned"
   OR OLD."banExpires" IS DISTINCT FROM NEW."banExpires")
EXECUTE FUNCTION realtime_notify_user_access_changed();

-- A user deletion already cascades through its sessions, invoking the session
-- trigger for each affected session. Do not duplicate those signals with another
-- user-delete notification. Ordinary session renewals/profile edits emit nothing.
