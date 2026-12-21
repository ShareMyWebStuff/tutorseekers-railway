-- Occurrences belong to the immutable message. Only the derived distinct
-- identity set is required by the account-private notification reader.
ALTER TABLE chat_room_message
  ADD COLUMN "mentionSpans" jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN "mentionRecipients" uuid[] NOT NULL DEFAULT '{}';
CREATE INDEX chat_room_mention_budget_idx ON chat_room_message
  ("senderIdentityId","createdAt" DESC) WHERE cardinality("mentionRecipients")>0;

CREATE FUNCTION chat_room_guard_mentions() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE item jsonb; pos integer; previous_end integer := 0;
        recipient uuid; recipients uuid[] := '{}'; matched integer;
BEGIN
  IF jsonb_typeof(NEW."mentionSpans") IS DISTINCT FROM 'array'
    OR jsonb_array_length(NEW."mentionSpans")>20 THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid mention array.';
  END IF;
  IF NEW."mentionSpans"='[]' THEN
    NEW."mentionRecipients":=recipients;
    RETURN NEW;
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(NEW."mentionSpans") LOOP
    pos:=(item->>'at')::integer;
    recipient:=(item->>'id')::uuid;
    IF pos IS NULL OR recipient IS NULL OR recipient=NEW."senderIdentityId"
       OR item<>jsonb_build_object('at',pos,'id',recipient,'admission',item->>'admission')
       OR pos<previous_end OR pos>10000 OR substr(NEW.body,pos+1,12)<>'@Participant' THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid mention position or recipient.';
    END IF;
    previous_end:=pos+12;
    IF NOT recipient=ANY(recipients) THEN recipients:=array_append(recipients,recipient); END IF;
  END LOOP;
  -- The room lock already fences admission changes. Validate the entire
  -- occurrence set in one statement, including repeated recipients.
  EXECUTE format('SELECT count(*) FROM jsonb_to_recordset($1) x(id uuid,admission text)
    JOIN %I.chat_room_member m ON m."roomId"=$2 AND m."identityId"=x.id
    WHERE m."membershipStatus"=''active'' AND m."leftAt" IS NULL
      AND to_char(m."joinedAt" AT TIME ZONE ''UTC'',''YYYY-MM-DD"T"HH24:MI:SS.US"Z"'')=x.admission',TG_TABLE_SCHEMA)
    INTO matched USING NEW."mentionSpans",NEW."roomId";
  IF matched<>jsonb_array_length(NEW."mentionSpans") OR cardinality(recipients)>10 THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid mention admission.';
  END IF;
  NEW."mentionRecipients":=recipients;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_message_mentions_guard BEFORE INSERT ON chat_room_message
  FOR EACH ROW EXECUTE FUNCTION chat_room_guard_mentions();
REVOKE ALL ON FUNCTION chat_room_guard_mentions() FROM PUBLIC;

ALTER TABLE chat_room_message_rate_limit DROP CONSTRAINT chat_room_message_rate_limit_action_check,
  ADD CONSTRAINT chat_room_message_rate_limit_action_check CHECK (action IN
    ('message-read','message-send','unread-summary','unread-read','notification-read','notification-write','moderation-read','moderation-write','mention-search'));

-- A timed mute can overlay a mentions-only preference without losing it.
ALTER TABLE chat_room_notification_preference
  DROP CONSTRAINT chat_room_notification_preference_mode_check,
  DROP CONSTRAINT chat_room_notification_preference_check,
  ADD CONSTRAINT chat_room_notification_preference_mode_check CHECK (mode IN ('inherit','enabled','mentions','muted')),
  ADD CONSTRAINT chat_room_notification_preference_check CHECK (mode IN ('muted','mentions') OR "muteUntil" IS NULL);
