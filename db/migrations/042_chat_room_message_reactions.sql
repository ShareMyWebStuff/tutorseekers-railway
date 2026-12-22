-- A continuous admission survives role changes. A new join gets a new
-- database-managed timestamp even if the history boundary has not moved.
CREATE TABLE chat_room_message_reaction (
  "roomId" uuid NOT NULL,
  "messageId" uuid NOT NULL,
  "reactorIdentityId" uuid NOT NULL,
  "admissionAt" timestamptz NOT NULL,
  "reactionCode" text NOT NULL CHECK ("reactionCode" IN
    ('understood','love','celebrate','applause','helpful','thinking')),
  active boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL CHECK (revision>0),
  "routeId" uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY ("roomId","messageId","reactorIdentityId","admissionAt","reactionCode"),
  FOREIGN KEY ("messageId","roomId") REFERENCES chat_room_message(id,"roomId"),
  FOREIGN KEY ("roomId","reactorIdentityId") REFERENCES chat_room_member("roomId","identityId")
);
CREATE INDEX chat_room_reaction_member_idx ON chat_room_message_reaction
  ("roomId","reactorIdentityId","admissionAt") WHERE active;
CREATE INDEX chat_room_reaction_route_idx ON chat_room_message_reaction
  ("routeId","roomId","messageId") INCLUDE ("reactorIdentityId");
REVOKE ALL ON chat_room_message_reaction FROM PUBLIC;

ALTER TABLE chat_room_message_rate_limit DROP CONSTRAINT chat_room_message_rate_limit_action_check,
  ADD CONSTRAINT chat_room_message_rate_limit_action_check CHECK (action IN
    ('message-read','message-send','unread-summary','unread-read','notification-read','notification-write',
     'moderation-read','moderation-write','mention-search','reaction-write','reaction-read'));

-- Compatible shared room locks for participants. The exclusive order used
-- by moderation and 041 fences the two retirement paths, even for SQL writers.
CREATE FUNCTION chat_room_guard_reaction() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE unavailable boolean;
BEGIN
  IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    RAISE EXCEPTION USING ERRCODE='25000',MESSAGE='Room writes require a fresh read committed snapshot.';
  END IF;
  EXECUTE format('SELECT 1 FROM %I.chat_room WHERE id=$1 FOR SHARE NOWAIT',TG_TABLE_SCHEMA) USING NEW."roomId";
  EXECUTE format('SELECT EXISTS(SELECT FROM %1$I.chat_room_moderation_case WHERE "messageId"=$1 AND protected)
    OR EXISTS(SELECT FROM %1$I.chat_room_message_moderation WHERE "messageId"=$1 AND removed)
    OR NOT EXISTS(SELECT FROM %1$I.chat_room_member WHERE "roomId"=$2 AND "identityId"=$3
      AND "joinedAt"=$4 AND "membershipStatus"=''active'' AND "leftAt" IS NULL)',TG_TABLE_SCHEMA)
    INTO unavailable USING NEW."messageId",NEW."roomId",NEW."reactorIdentityId",NEW."admissionAt";
  IF unavailable THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Message unavailable.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_guard_active_reaction BEFORE INSERT OR UPDATE ON chat_room_message_reaction
  FOR EACH ROW WHEN (NEW.active) EXECUTE FUNCTION chat_room_guard_reaction();

CREATE FUNCTION chat_room_retire_reactions() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE route uuid:=gen_random_uuid(); affected bigint; remaining boolean;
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
  GET DIAGNOSTICS affected=ROW_COUNT;
  EXECUTE format('SELECT EXISTS(SELECT FROM %I.chat_room_message_reaction
    WHERE "roomId"=$1 AND "messageId"=$2 AND active)',TG_TABLE_SCHEMA) INTO remaining USING NEW."roomId",NEW."messageId";
  IF remaining THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Reaction retirement failed.';
  END IF;
  -- Removal has a moderation event. Protection alone leaves the body visible.
  IF TG_TABLE_NAME='chat_room_moderation_case' AND affected>0 THEN
    PERFORM pg_notify('tutorseekers_realtime',json_build_object('version',1,'eventId',gen_random_uuid(),
      'type','chat.room.reactions_changed','routeId',route,
      'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'roomId',NEW."roomId",'messageId',NEW."messageId")::text);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_retire_protected_reactions AFTER INSERT OR UPDATE ON chat_room_moderation_case
  FOR EACH ROW WHEN (NEW.protected) EXECUTE FUNCTION chat_room_retire_reactions();
CREATE TRIGGER chat_room_retire_removed_reactions AFTER INSERT OR UPDATE ON chat_room_message_moderation
  FOR EACH ROW WHEN (NEW.removed) EXECUTE FUNCTION chat_room_retire_reactions();
CREATE TRIGGER chat_room_retire_departed_reactions AFTER UPDATE ON chat_room_member
  FOR EACH ROW WHEN (NEW."joinedAt" IS DISTINCT FROM OLD."joinedAt" OR
    (OLD."membershipStatus"='active' AND NEW."membershipStatus"<>'active'))
  EXECUTE FUNCTION chat_room_retire_reactions();
REVOKE ALL ON FUNCTION chat_room_guard_reaction(),chat_room_retire_reactions() FROM PUBLIC;
