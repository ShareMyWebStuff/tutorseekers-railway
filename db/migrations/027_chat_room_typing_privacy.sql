-- Room typing is new explicit consent, independent of existing room visibility.
-- Existing rows, new accounts and absent lazy preferences remain opted out.
ALTER TABLE account_presence_preference
  ADD COLUMN "shareRoomTyping" boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION account_presence_preference_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE account_exists boolean;
BEGIN
  IF TG_OP='DELETE' THEN
    EXECUTE pg_catalog.format('SELECT EXISTS(SELECT 1 FROM %I."user" WHERE id=$1)',TG_TABLE_SCHEMA) INTO account_exists USING OLD."userId";
    IF account_exists THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Preference ownership cannot be reset.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='INSERT' THEN
    NEW.version:=CASE WHEN NEW."shareOnlinePresence" OR NEW."sendReadReceipts" OR NEW."browserNotificationsEnabled" OR NEW."emailNotificationsEnabled" OR NEW."shareRoomPresence" OR NEW."shareRoomTyping" THEN 1 ELSE 0 END;
    NEW."readReceiptGeneration":=CASE WHEN NEW."sendReadReceipts" THEN 1 ELSE 0 END;
    NEW."emailNotificationGeneration":=CASE WHEN NEW."emailNotificationsEnabled" THEN 1 ELSE 0 END;
  ELSE
    IF OLD."userId" IS DISTINCT FROM NEW."userId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Preference ownership cannot be rewritten.'; END IF;
    NEW.version:=OLD.version+CASE WHEN OLD."shareOnlinePresence" IS DISTINCT FROM NEW."shareOnlinePresence" OR OLD."sendReadReceipts" IS DISTINCT FROM NEW."sendReadReceipts" OR OLD."browserNotificationsEnabled" IS DISTINCT FROM NEW."browserNotificationsEnabled" OR OLD."emailNotificationsEnabled" IS DISTINCT FROM NEW."emailNotificationsEnabled" OR OLD."shareRoomPresence" IS DISTINCT FROM NEW."shareRoomPresence" OR OLD."shareRoomTyping" IS DISTINCT FROM NEW."shareRoomTyping" THEN 1 ELSE 0 END;
    NEW."readReceiptGeneration":=OLD."readReceiptGeneration"+CASE WHEN OLD."sendReadReceipts" IS DISTINCT FROM NEW."sendReadReceipts" THEN 1 ELSE 0 END;
    NEW."emailNotificationGeneration":=OLD."emailNotificationGeneration"+CASE WHEN OLD."emailNotificationsEnabled" IS DISTINCT FROM NEW."emailNotificationsEnabled" THEN 1 ELSE 0 END;
  END IF;
  RETURN NEW;
END;
$$;

-- Only durable privacy preference changes reuse the minimal invalidation.
-- No typing event, draft, room identifier or activity timestamp is persisted.
CREATE OR REPLACE FUNCTION account_presence_preference_notify() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE event_payload text;
BEGIN
  IF TG_OP='INSERT' AND NEW."shareOnlinePresence" IS FALSE AND NEW."shareRoomPresence" IS FALSE AND NEW."shareRoomTyping" IS FALSE THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD."shareOnlinePresence" IS NOT DISTINCT FROM NEW."shareOnlinePresence" AND OLD."shareRoomPresence" IS NOT DISTINCT FROM NEW."shareRoomPresence" AND OLD."shareRoomTyping" IS NOT DISTINCT FROM NEW."shareRoomTyping" THEN RETURN NEW; END IF;
  event_payload:=pg_catalog.json_build_object('version',1,'eventId',pg_catalog.gen_random_uuid()::text,'type','presence.preference_changed',
    'occurredAt',pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'userId',NEW."userId")::text;
  IF pg_catalog.octet_length(event_payload)<=2048 THEN PERFORM pg_catalog.pg_notify('tutorseekers_realtime',event_payload); END IF;
  RETURN NEW;
END;
$$;
