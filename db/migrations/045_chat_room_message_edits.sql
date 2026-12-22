-- Revision zero remains the original immutable message. No cascading evidence loss.
CREATE TABLE chat_room_message_revision (
  "messageId" uuid NOT NULL,
  "roomId" uuid NOT NULL,
  revision integer NOT NULL CHECK (revision BETWEEN 1 AND 20),
  "actorIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "clientEditId" uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000 AND messaging_trim(body)<>''),
  "mentionSpans" jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof("mentionSpans")='array' AND jsonb_array_length("mentionSpans")<=20),
  "acceptedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY ("messageId",revision),
  UNIQUE ("actorIdentityId","clientEditId"),
  FOREIGN KEY ("messageId","roomId") REFERENCES chat_room_message(id,"roomId")
);
CREATE INDEX chat_room_revision_search ON chat_room_message_revision USING gin(to_tsvector('simple'::regconfig,body));
CREATE INDEX chat_room_revision_room ON chat_room_message_revision ("roomId","messageId",revision DESC);
REVOKE ALL ON chat_room_message_revision FROM PUBLIC;

-- Share existing spam allowances and bounded cleanup across sends and edits.
ALTER TABLE chat_room_content_acceptance DROP CONSTRAINT chat_room_content_acceptance_pkey,
  ADD COLUMN revision integer NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 20),
  ADD PRIMARY KEY ("messageId",revision);
ALTER TABLE chat_room_message_report ADD COLUMN "messageRevision" integer NOT NULL DEFAULT 0
  CHECK ("messageRevision" BETWEEN 0 AND 20);
ALTER TABLE chat_room_message_rate_limit DROP CONSTRAINT chat_room_message_rate_limit_action_check,
  ADD CONSTRAINT chat_room_message_rate_limit_action_check CHECK (action IN
    ('message-read','message-send','unread-summary','unread-read','notification-read','notification-write',
     'moderation-read','moderation-write','mention-search','reaction-write','reaction-read','bookmark-read','bookmark-write',
     'edit-write','edit-history'));

CREATE FUNCTION chat_room_guard_revision() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE previous record; item jsonb; pos integer; previous_end integer:=0; idx integer:=0;
BEGIN
  IF TG_OP<>'INSERT' OR current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Message revisions are append only under read committed.';
  END IF;
  EXECUTE format('SELECT 1 FROM %I.chat_room WHERE id=$1 FOR UPDATE NOWAIT',TG_TABLE_SCHEMA) USING NEW."roomId";
  EXECUTE format('SELECT m."createdAt",COALESCE(e.revision,0) AS revision,COALESCE(e.body,m.body) AS body,
      COALESCE(e."mentionSpans",m."mentionSpans") AS spans
    FROM %1$I.chat_room_message m JOIN %1$I.chat_room r ON r.id=m."roomId"
    JOIN %1$I.chat_room_member a ON a."roomId"=r.id AND a."identityId"=m."senderIdentityId"
    LEFT JOIN LATERAL (SELECT * FROM %1$I.chat_room_message_revision WHERE "messageId"=m.id ORDER BY revision DESC LIMIT 1) e ON true
    WHERE m.id=$1 AND r.id=$2 AND m."senderIdentityId"=$3 AND a."membershipStatus"=''active'' AND a."leftAt" IS NULL
      AND m."createdAt">=a."joinedAt" AND m."messageSequence">=a."historyStartSequence"
      AND r.status=''active'' AND (r."expiresAt" IS NULL OR r."expiresAt">clock_timestamp())
      AND (r."ownerIdentityId"=$3 OR r."postingMode"=''all_members'' OR (r."postingMode"=''moderators_only'' AND a."membershipRole"=''moderator''))
      AND NOT EXISTS (SELECT FROM %1$I.chat_room_posting_mute WHERE "roomId"=$2 AND "identityId"=$3 AND "revokedAt" IS NULL AND ("expiresAt" IS NULL OR "expiresAt">clock_timestamp()))
      AND NOT EXISTS (SELECT FROM %1$I.chat_room_message_moderation WHERE "messageId"=$1 AND removed)
      AND NOT EXISTS (SELECT FROM %1$I.chat_room_moderation_case WHERE "messageId"=$1 AND (protected OR status IN (''open'',''under_review'',''escalated'')))
      AND NOT EXISTS (SELECT FROM %1$I.chat_room_message_report WHERE "messageId"=$1 AND active)',TG_TABLE_SCHEMA)
    INTO previous USING NEW."messageId",NEW."roomId",NEW."actorIdentityId";
  NEW."acceptedAt":=clock_timestamp();
  IF previous.revision IS NULL OR NEW.revision<>previous.revision+1 OR NEW.body=previous.body
     OR NEW."acceptedAt">=previous."createdAt"+interval '60 minutes' THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Message revision unavailable.';
  END IF;
  -- Occurrences can only survive in their previous order and original admission.
  FOR item IN SELECT value FROM jsonb_array_elements(NEW."mentionSpans") LOOP
    pos:=(item->>'at')::integer;
    IF pos IS NULL OR pos<previous_end OR substr(NEW.body,pos+1,12)<>'@Participant'
      OR (item-'at') IS DISTINCT FROM ((previous.spans->idx)-'at') THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Invalid retained mention.';
    END IF;
    idx:=idx+1; previous_end:=pos+12;
  END LOOP;
  IF idx>0 AND idx<>jsonb_array_length(previous.spans) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Ambiguous retained mentions.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_revision_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_message_revision
  FOR EACH ROW EXECUTE FUNCTION chat_room_guard_revision();

CREATE FUNCTION chat_room_guard_report_revision() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE current_revision integer;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW."messageRevision" IS DISTINCT FROM OLD."messageRevision" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Immutable report revision.';
    END IF;
    RETURN NEW;
  END IF;
  EXECUTE format('SELECT 1 FROM %1$I.chat_room r JOIN %1$I.chat_room_message m ON m."roomId"=r.id WHERE m.id=$1 FOR UPDATE OF r NOWAIT',TG_TABLE_SCHEMA) USING NEW."messageId";
  EXECUTE format('SELECT COALESCE(max(revision),0) FROM %I.chat_room_message_revision WHERE "messageId"=$1',TG_TABLE_SCHEMA)
    INTO current_revision USING NEW."messageId";
  IF NEW."messageRevision"<>current_revision OR current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Stale report revision.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_report_revision_guard BEFORE INSERT OR UPDATE ON chat_room_message_report
  FOR EACH ROW EXECUTE FUNCTION chat_room_guard_report_revision();
REVOKE ALL ON FUNCTION chat_room_guard_revision(),chat_room_guard_report_revision() FROM PUBLIC;
