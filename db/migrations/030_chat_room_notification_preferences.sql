-- Lazy defaults keep group notifications independent from private messaging,
-- email, external push, unread cursors and presence/typing consent.
CREATE TABLE account_group_notification_preference (
  "userId" text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  sound boolean NOT NULL DEFAULT false,
  content text NOT NULL DEFAULT 'generic' CHECK (content IN ('generic','room_name')),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision>=0),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE chat_room_notification_preference (
  "roomId" uuid NOT NULL,
  "identityId" uuid NOT NULL,
  "admissionAt" timestamptz NOT NULL,
  mode text NOT NULL DEFAULT 'inherit' CHECK (mode IN ('inherit','enabled','muted')),
  "muteUntil" timestamptz,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision>=0),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY ("roomId","identityId"),
  FOREIGN KEY ("roomId","identityId") REFERENCES chat_room_member("roomId","identityId") ON DELETE CASCADE,
  CHECK (mode='muted' OR "muteUntil" IS NULL)
);
CREATE INDEX chat_room_notification_preference_identity_idx ON chat_room_notification_preference ("identityId","roomId");

CREATE FUNCTION chat_notification_preference_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE changed boolean; current_admission timestamptz; account_exists boolean; current_user_id text;
BEGIN
  IF TG_OP='DELETE' THEN
    IF TG_TABLE_NAME='account_group_notification_preference' THEN
      EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I."user" WHERE id=$1)',TG_TABLE_SCHEMA) INTO account_exists USING OLD."userId";
      IF account_exists THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Preference ownership cannot be reset.'; END IF;
    ELSE
      EXECUTE format('SELECT "joinedAt" FROM %I.chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',TG_TABLE_SCHEMA)
        INTO current_admission USING OLD."roomId",OLD."identityId";
      EXECUTE format('SELECT "userId" FROM %I.messaging_identity WHERE id=$1',TG_TABLE_SCHEMA)
        INTO current_user_id USING OLD."identityId";
      IF current_user_id IS NOT NULL AND current_admission IS NOT DISTINCT FROM OLD."admissionAt" THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A continuous admission preference cannot be reset.';
      END IF;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_TABLE_NAME='chat_room_notification_preference' THEN
    EXECUTE format('SELECT "joinedAt" FROM %I.chat_room_member WHERE "roomId"=$1 AND "identityId"=$2 AND "membershipStatus"=''active'' AND "leftAt" IS NULL FOR SHARE',TG_TABLE_SCHEMA)
      INTO current_admission USING NEW."roomId",NEW."identityId";
    IF current_admission IS NULL OR current_admission IS DISTINCT FROM NEW."admissionAt" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A current membership admission is required.';
    END IF;
  END IF;
  IF TG_OP='INSERT' THEN
    IF TG_TABLE_NAME='account_group_notification_preference' THEN
      NEW.revision:=CASE WHEN NEW.enabled AND NOT NEW.sound AND NEW.content='generic' THEN 0 ELSE 1 END;
    ELSE
      NEW.revision:=CASE WHEN NEW.mode='inherit' AND NEW."muteUntil" IS NULL THEN 0 ELSE 1 END;
    END IF;
    NEW."createdAt":=clock_timestamp(); NEW."updatedAt":=NEW."createdAt";
  ELSE
    IF TG_TABLE_NAME='account_group_notification_preference' THEN
      IF OLD."userId" IS DISTINCT FROM NEW."userId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Preference ownership cannot be rewritten.'; END IF;
      changed:=ROW(OLD.enabled,OLD.sound,OLD.content) IS DISTINCT FROM ROW(NEW.enabled,NEW.sound,NEW.content);
    ELSE
      IF ROW(OLD."roomId",OLD."identityId",OLD."admissionAt") IS DISTINCT FROM ROW(NEW."roomId",NEW."identityId",NEW."admissionAt") THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Preference admission cannot be rewritten.';
      END IF;
      changed:=ROW(OLD.mode,OLD."muteUntil") IS DISTINCT FROM ROW(NEW.mode,NEW."muteUntil");
    END IF;
    NEW.revision:=OLD.revision+CASE WHEN changed THEN 1 ELSE 0 END;
    NEW."createdAt":=OLD."createdAt"; NEW."updatedAt":=CASE WHEN changed THEN clock_timestamp() ELSE OLD."updatedAt" END;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER account_group_notification_preference_guard BEFORE INSERT OR UPDATE OR DELETE ON account_group_notification_preference
  FOR EACH ROW EXECUTE FUNCTION chat_notification_preference_guard();
CREATE TRIGGER chat_room_notification_preference_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_notification_preference
  FOR EACH ROW EXECUTE FUNCTION chat_notification_preference_guard();

-- The durable member row survives leave/rejoin. A genuine replacement admission
-- starts with lazy defaults; role-only and read changes preserve saved choices.
CREATE FUNCTION chat_notification_membership_admission_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF OLD."joinedAt" IS DISTINCT FROM NEW."joinedAt" THEN
    EXECUTE format('DELETE FROM %I.chat_room_notification_preference WHERE "roomId"=$1 AND "identityId"=$2',TG_TABLE_SCHEMA)
      USING NEW."roomId",NEW."identityId";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_notification_membership_admission_changed AFTER UPDATE OF "joinedAt" ON chat_room_member
  FOR EACH ROW EXECUTE FUNCTION chat_notification_membership_admission_changed();

-- Account deletion retires the protected messaging identity rather than
-- deleting message/member history. Its private room choices have no reason to
-- survive that retirement and must not attach to another future account.
CREATE FUNCTION chat_notification_identity_retired() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF OLD."userId" IS NOT NULL AND NEW."userId" IS NULL THEN
    EXECUTE format('DELETE FROM %I.chat_room_notification_preference WHERE "identityId"=$1',TG_TABLE_SCHEMA) USING NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_notification_identity_retired AFTER UPDATE OF "userId" ON messaging_identity
  FOR EACH ROW EXECUTE FUNCTION chat_notification_identity_retired();

-- New consumers understand this separate, private, content-free contract.
-- Deploy their compatibility support before enabling writes in the website.
CREATE FUNCTION chat_notification_preference_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE account_id text; room_id uuid; payload text;
BEGIN
  IF TG_OP='INSERT' THEN
    IF TG_TABLE_NAME='account_group_notification_preference' THEN
      IF NEW.enabled AND NOT NEW.sound AND NEW.content='generic' THEN RETURN NEW; END IF;
    ELSE
      IF NEW.mode='inherit' AND NEW."muteUntil" IS NULL THEN RETURN NEW; END IF;
    END IF;
  END IF;
  IF TG_OP='UPDATE' AND NEW.revision=OLD.revision THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='account_group_notification_preference' THEN account_id:=NEW."userId"; room_id:=NULL;
  ELSE
    room_id:=NEW."roomId";
    EXECUTE format('SELECT "userId" FROM %I.messaging_identity WHERE id=$1',TG_TABLE_SCHEMA) INTO account_id USING NEW."identityId";
  END IF;
  IF account_id IS NULL THEN RETURN NEW; END IF;
  payload:=json_build_object('version',1,'eventId',gen_random_uuid()::text,'type','chat.notifications.preference_changed',
    'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'userId',account_id,'roomId',room_id)::text;
  IF octet_length(payload)<=2048 THEN PERFORM pg_notify('tutorseekers_realtime',payload); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER account_group_notification_preference_changed AFTER INSERT OR UPDATE ON account_group_notification_preference
  FOR EACH ROW EXECUTE FUNCTION chat_notification_preference_changed();
CREATE TRIGGER chat_room_notification_preference_changed AFTER INSERT OR UPDATE ON chat_room_notification_preference
  FOR EACH ROW EXECUTE FUNCTION chat_notification_preference_changed();

ALTER TABLE chat_room_message_rate_limit DROP CONSTRAINT chat_room_message_rate_limit_action_check;
ALTER TABLE chat_room_message_rate_limit ADD CONSTRAINT chat_room_message_rate_limit_action_check
  CHECK (action IN ('message-read','message-send','unread-summary','unread-read','notification-read','notification-write'));
REVOKE ALL ON TABLE account_group_notification_preference,chat_room_notification_preference FROM PUBLIC;
REVOKE ALL ON FUNCTION chat_notification_preference_guard(),chat_notification_membership_admission_changed(),chat_notification_identity_retired(),chat_notification_preference_changed() FROM PUBLIC;
