-- One reference per owner and original. An inactive row retains the revision
-- so a delayed capability cannot reverse a later removal or a new admission.
CREATE TABLE chat_room_message_bookmark (
  "ownerIdentityId" uuid NOT NULL,
  "messageId" uuid NOT NULL,
  "roomId" uuid NOT NULL,
  "admissionAt" timestamptz NOT NULL,
  "savedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  active boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  PRIMARY KEY ("ownerIdentityId","messageId"),
  FOREIGN KEY ("messageId","roomId") REFERENCES chat_room_message(id,"roomId"),
  FOREIGN KEY ("roomId","ownerIdentityId") REFERENCES chat_room_member("roomId","identityId")
);
CREATE INDEX chat_room_bookmark_owner_idx ON chat_room_message_bookmark
  ("ownerIdentityId","savedAt" DESC,"messageId" DESC) WHERE active;
CREATE INDEX chat_room_bookmark_room_idx ON chat_room_message_bookmark
  ("ownerIdentityId","roomId","savedAt" DESC,"messageId" DESC) WHERE active;
CREATE INDEX chat_room_bookmark_retire_idx ON chat_room_message_bookmark ("messageId","roomId") WHERE active;
REVOKE ALL ON chat_room_message_bookmark FROM PUBLIC;

ALTER TABLE chat_room_message_rate_limit DROP CONSTRAINT chat_room_message_rate_limit_action_check,
  ADD CONSTRAINT chat_room_message_rate_limit_action_check CHECK (action IN
    ('message-read','message-send','unread-summary','unread-read','notification-read','notification-write',
     'moderation-read','moderation-write','mention-search','reaction-write','reaction-read','bookmark-read','bookmark-write'));

-- Compatible shared room locks for participants. The exclusive order used
-- by moderation and 041 fences the two retirement paths, even for SQL writers.
CREATE FUNCTION chat_room_guard_bookmark() RETURNS trigger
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
    INTO unavailable USING NEW."messageId",NEW."roomId",NEW."ownerIdentityId",NEW."admissionAt";
  IF unavailable THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Message unavailable.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_guard_active_bookmark BEFORE INSERT OR UPDATE ON chat_room_message_bookmark
  FOR EACH ROW WHEN (NEW.active) EXECUTE FUNCTION chat_room_guard_bookmark();

CREATE FUNCTION chat_room_retire_bookmarks() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE remaining boolean;
BEGIN
  IF TG_TABLE_NAME='chat_room_member' THEN
    EXECUTE format('UPDATE %I.chat_room_message_bookmark SET active=false,revision=revision+1
      WHERE "roomId"=$1 AND "ownerIdentityId"=$2 AND "admissionAt"=$3 AND active',TG_TABLE_SCHEMA)
      USING OLD."roomId",OLD."identityId",OLD."joinedAt";
    RETURN NEW;
  END IF;
  EXECUTE format('SELECT 1 FROM %I.chat_room WHERE id=$1 FOR UPDATE NOWAIT',TG_TABLE_SCHEMA) USING NEW."roomId";
  EXECUTE format('UPDATE %I.chat_room_message_bookmark SET active=false,revision=revision+1
    WHERE "roomId"=$1 AND "messageId"=$2 AND active',TG_TABLE_SCHEMA) USING NEW."roomId",NEW."messageId";
  EXECUTE format('SELECT EXISTS(SELECT FROM %I.chat_room_message_bookmark
    WHERE "roomId"=$1 AND "messageId"=$2 AND active)',TG_TABLE_SCHEMA) INTO remaining USING NEW."roomId",NEW."messageId";
  IF remaining THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Bookmark retirement failed.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_retire_protected_bookmarks AFTER INSERT OR UPDATE ON chat_room_moderation_case
  FOR EACH ROW WHEN (NEW.protected) EXECUTE FUNCTION chat_room_retire_bookmarks();
CREATE TRIGGER chat_room_retire_removed_bookmarks AFTER INSERT OR UPDATE ON chat_room_message_moderation
  FOR EACH ROW WHEN (NEW.removed) EXECUTE FUNCTION chat_room_retire_bookmarks();
CREATE TRIGGER chat_room_retire_departed_bookmarks AFTER UPDATE ON chat_room_member
  FOR EACH ROW WHEN (NEW."joinedAt" IS DISTINCT FROM OLD."joinedAt" OR
    (OLD."membershipStatus"='active' AND NEW."membershipStatus"<>'active'))
  EXECUTE FUNCTION chat_room_retire_bookmarks();
REVOKE ALL ON FUNCTION chat_room_guard_bookmark(),chat_room_retire_bookmarks() FROM PUBLIC;
