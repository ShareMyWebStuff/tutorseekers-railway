-- Persist only an explicit preference and its concurrency/invalidation marker.
-- Lazy absent rows mean disabled/version0 for every existing and future user.
CREATE TABLE account_presence_preference (
  "userId" text PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE,
  "shareOnlinePresence" boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0)
);

ALTER TABLE messaging_api_rate_limit DROP CONSTRAINT messaging_api_rate_limit_action_check;
ALTER TABLE messaging_api_rate_limit ADD CONSTRAINT messaging_api_rate_limit_action_check
  CHECK (action IN ('browse','recipients','create','send','read','archive','unread','draft-access','sync','privacy-read','privacy-write'));

CREATE FUNCTION account_presence_preference_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE account_exists boolean;
BEGIN
  IF TG_OP='DELETE' THEN
    -- Account FK cascade remains supported. Retaining a live user's marker
    -- prevents row deletion/recreation from accepting an obsolete opt-in.
    EXECUTE pg_catalog.format('SELECT EXISTS(SELECT 1 FROM %I."user" WHERE id=$1)',TG_TABLE_SCHEMA)
      INTO account_exists USING OLD."userId";
    IF account_exists THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Presence preference ownership cannot be reset.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='INSERT' THEN
    NEW.version := CASE WHEN NEW."shareOnlinePresence" THEN 1 ELSE 0 END;
  ELSE
    IF OLD."userId" IS DISTINCT FROM NEW."userId" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Presence preference ownership cannot be rewritten.';
    END IF;
    NEW.version := OLD.version+CASE WHEN OLD."shareOnlinePresence" IS DISTINCT FROM NEW."shareOnlinePresence" THEN 1 ELSE 0 END;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER account_presence_preference_guard
BEFORE INSERT OR UPDATE OR DELETE ON account_presence_preference
FOR EACH ROW EXECUTE FUNCTION account_presence_preference_guard();

CREATE FUNCTION account_presence_preference_notify() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE event_payload text;
BEGIN
  IF TG_OP='INSERT' AND NEW."shareOnlinePresence" IS FALSE THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD."shareOnlinePresence" IS NOT DISTINCT FROM NEW."shareOnlinePresence" THEN RETURN NEW; END IF;
  event_payload := pg_catalog.json_build_object(
    'version',1,
    'eventId',pg_catalog.gen_random_uuid()::text,
    'type','presence.preference_changed',
    'occurredAt',pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'userId',NEW."userId"
  )::text;
  IF pg_catalog.octet_length(event_payload)<=2048 THEN
    PERFORM pg_catalog.pg_notify('tutorseekers_realtime',event_payload);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER account_presence_preference_changed
AFTER INSERT OR UPDATE ON account_presence_preference
FOR EACH ROW EXECUTE FUNCTION account_presence_preference_notify();
