-- Retain 042's invoker privileges, AFTER triggers, lock order and retirement.
-- Rotate routes as before to obsolete queued ordinary activity. Eligibility
-- is authorised by original message visibility, independent of any reactor.
CREATE OR REPLACE FUNCTION chat_room_retire_reactions() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE route uuid:=gen_random_uuid(); remaining boolean;
BEGIN
  IF TG_TABLE_NAME='chat_room_member' THEN
    EXECUTE format('UPDATE %I.chat_room_message_reaction SET active=false,revision=revision+1
      WHERE "roomId"=$1 AND "reactorIdentityId"=$2 AND "admissionAt"=$3 AND active',TG_TABLE_SCHEMA)
      USING OLD."roomId",OLD."identityId",OLD."joinedAt";
    RETURN NEW;
  END IF;
  -- The companion 041 triggers already demand READ COMMITTED.
  EXECUTE format('SELECT 1 FROM %I.chat_room WHERE id=$1 FOR UPDATE NOWAIT',TG_TABLE_SCHEMA) USING NEW."roomId";
  EXECUTE format('UPDATE %I.chat_room_message_reaction SET active=false,revision=revision+1,"routeId"=$3
    WHERE "roomId"=$1 AND "messageId"=$2 AND active',TG_TABLE_SCHEMA) USING NEW."roomId",NEW."messageId",route;
  EXECUTE format('SELECT EXISTS(SELECT FROM %I.chat_room_message_reaction
    WHERE "roomId"=$1 AND "messageId"=$2 AND active)',TG_TABLE_SCHEMA) INTO remaining USING NEW."roomId",NEW."messageId";
  IF remaining THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Reaction retirement failed.';
  END IF;
  -- Eligibility follows the persisted transition even if no row existed.
  -- Keep removal on the existing moderation path. Suppress later edits
  -- to an already protected case, including subsequent report updates.
  IF TG_TABLE_NAME='chat_room_moderation_case' THEN
    IF TG_OP='UPDATE' THEN
      IF OLD.protected THEN RETURN NEW; END IF;
    END IF;
    PERFORM pg_notify('tutorseekers_realtime',json_build_object('version',1,'eventId',gen_random_uuid(),
      'type','chat.room.reaction_eligibility_changed',
      'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'roomId',NEW."roomId",'messageId',NEW."messageId")::text);
  END IF;
  RETURN NEW;
END $$;
