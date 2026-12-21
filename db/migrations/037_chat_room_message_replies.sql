-- Relationship only: quoted bodies and author details remain authoritative.
ALTER TABLE chat_room_message ADD COLUMN "replyToMessageId" uuid
  REFERENCES chat_room_message(id) ON DELETE NO ACTION;

-- The existing message guard allocates the sequence first and continues to
-- reject every UPDATE/DELETE. Target PK lookup needs no additional index.
CREATE FUNCTION chat_room_guard_message_reply() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE parent_room uuid; parent_sequence bigint;
BEGIN
  IF NEW."replyToMessageId" IS NULL THEN RETURN NEW; END IF;
  IF NEW."replyToMessageId"=NEW.id THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Invalid chat reply relationship.';
  END IF;
  EXECUTE pg_catalog.format('SELECT "roomId","messageSequence" FROM %I.chat_room_message WHERE id=$1',TG_TABLE_SCHEMA)
    INTO parent_room,parent_sequence USING NEW."replyToMessageId";
  IF parent_room IS DISTINCT FROM NEW."roomId" OR parent_sequence IS NULL OR parent_sequence>=NEW."messageSequence" THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Invalid chat reply relationship.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER chat_room_message_reply_guard BEFORE INSERT ON chat_room_message
FOR EACH ROW EXECUTE FUNCTION chat_room_guard_message_reply();
REVOKE ALL ON FUNCTION chat_room_guard_message_reply() FROM PUBLIC;
