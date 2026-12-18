-- One committed message -> one transient routing hint, regardless of room size.
-- Reuse the existing persistent listener. No bodies, per-recipient outbox, new
-- service or SECURITY DEFINER functions are introduced.
CREATE FUNCTION chat_room_publish_live_change(kind text, room_id uuid, message_id uuid DEFAULT NULL, user_id text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE payload jsonb;
BEGIN
  IF kind NOT IN ('chat.room.message_created','chat.room.access_changed','chat.room.account_changed') THEN
    RAISE EXCEPTION 'Unsupported room change';
  END IF;
  payload := jsonb_build_object('version',1,'eventId',gen_random_uuid()::text,'type',kind,
    'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  IF kind='chat.room.account_changed' THEN payload:=payload||jsonb_build_object('userId',user_id);
  ELSE payload:=payload||jsonb_build_object('roomId',room_id);
    IF kind='chat.room.message_created' THEN payload:=payload||jsonb_build_object('messageId',message_id); END IF;
  END IF;
  IF octet_length(payload::text)<=2048 THEN PERFORM pg_notify('tutorseekers_realtime',payload::text); END IF;
END $$;

CREATE FUNCTION chat_room_live_message_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  EXECUTE format('SELECT %I.chat_room_publish_live_change($1,$2,$3)',TG_TABLE_SCHEMA)
    USING 'chat.room.message_created',NEW."roomId",NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_live_message_changed AFTER INSERT ON chat_room_message
FOR EACH ROW EXECUTE FUNCTION chat_room_live_message_changed();

CREATE FUNCTION chat_room_live_configuration_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  EXECUTE format('SELECT %I.chat_room_publish_live_change($1,$2)',TG_TABLE_SCHEMA) USING 'chat.room.access_changed',NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_live_configuration_changed AFTER UPDATE ON chat_room FOR EACH ROW
WHEN (ROW(OLD."ownerIdentityId",OLD."ownershipType",OLD.name,OLD.description,OLD.subject,OLD."educationLevel",OLD.visibility,OLD.audience,OLD.status,OLD."postingMode",OLD."maxMembers",OLD.rules,OLD."expiresAt")
  IS DISTINCT FROM ROW(NEW."ownerIdentityId",NEW."ownershipType",NEW.name,NEW.description,NEW.subject,NEW."educationLevel",NEW.visibility,NEW.audience,NEW.status,NEW."postingMode",NEW."maxMembers",NEW.rules,NEW."expiresAt"))
EXECUTE FUNCTION chat_room_live_configuration_changed();

CREATE FUNCTION chat_room_live_membership_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP='UPDATE' AND ROW(OLD."membershipRole",OLD."membershipStatus",OLD."membershipGeneration",OLD."restrictionRevision",OLD."historyStartSequence",OLD."leftAt")
    IS NOT DISTINCT FROM ROW(NEW."membershipRole",NEW."membershipStatus",NEW."membershipGeneration",NEW."restrictionRevision",NEW."historyStartSequence",NEW."leftAt") THEN RETURN NEW; END IF;
  IF TG_OP='DELETE' THEN
    EXECUTE format('SELECT %I.chat_room_publish_live_change($1,$2)',TG_TABLE_SCHEMA) USING 'chat.room.access_changed',OLD."roomId";
    RETURN OLD;
  END IF;
  EXECUTE format('SELECT %I.chat_room_publish_live_change($1,$2)',TG_TABLE_SCHEMA) USING 'chat.room.access_changed',NEW."roomId";
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_live_membership_changed AFTER INSERT OR UPDATE OR DELETE ON chat_room_member
FOR EACH ROW EXECUTE FUNCTION chat_room_live_membership_changed();

-- Private-conversation access notifications alone miss peers who share only a
-- group room. Publish each affected account once; service-local subscriptions
-- provide targeting, without enumerating durable room memberships.
CREATE FUNCTION chat_room_live_account_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE affected text; blockers uuid[];
BEGIN
  IF TG_TABLE_NAME='user_block' THEN
    IF TG_OP='DELETE' THEN blockers:=ARRAY[OLD."blockerIdentityId",OLD."blockedIdentityId"];
    ELSE blockers:=ARRAY[NEW."blockerIdentityId",NEW."blockedIdentityId"]; END IF;
    FOR affected IN EXECUTE format('SELECT DISTINCT "userId" FROM %I.messaging_identity WHERE id=ANY($1) AND "userId" IS NOT NULL',TG_TABLE_SCHEMA) USING blockers LOOP
      EXECUTE format('SELECT %I.chat_room_publish_live_change($1,NULL,NULL,$2)',TG_TABLE_SCHEMA) USING 'chat.room.account_changed',affected;
    END LOOP;
  ELSE
    IF TG_OP<>'INSERT' THEN
      affected:=OLD."userId";
      IF affected IS NOT NULL THEN EXECUTE format('SELECT %I.chat_room_publish_live_change($1,NULL,NULL,$2)',TG_TABLE_SCHEMA) USING 'chat.room.account_changed',affected; END IF;
    END IF;
    IF TG_OP='INSERT' OR (TG_OP='UPDATE' AND OLD."userId" IS DISTINCT FROM NEW."userId") THEN
      affected:=NEW."userId";
      IF affected IS NOT NULL THEN EXECUTE format('SELECT %I.chat_room_publish_live_change($1,NULL,NULL,$2)',TG_TABLE_SCHEMA) USING 'chat.room.account_changed',affected; END IF;
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
CREATE TRIGGER chat_room_live_block_changed AFTER INSERT OR DELETE ON user_block
FOR EACH ROW EXECUTE FUNCTION chat_room_live_account_changed();
-- Existing migration009 profile signals already include the changed account,
-- including owners with no private conversation. Do not duplicate them.
CREATE TRIGGER chat_room_live_identity_changed AFTER DELETE OR UPDATE OF "userId" ON messaging_identity
FOR EACH ROW EXECUTE FUNCTION chat_room_live_account_changed();

REVOKE ALL ON FUNCTION chat_room_publish_live_change(text,uuid,uuid,text),chat_room_live_message_changed(),
  chat_room_live_configuration_changed(),chat_room_live_membership_changed(),chat_room_live_account_changed() FROM PUBLIC;
