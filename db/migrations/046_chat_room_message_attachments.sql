-- One row owns one opaque object family. Only the worker can write the
-- inspection proof. Published rows and their association are never deleted.
CREATE TABLE chat_room_attachment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "roomId" uuid NOT NULL, "ownerId" uuid NOT NULL, admission timestamptz NOT NULL,
  "sessionHash" text NOT NULL CHECK (length("sessionHash")=64),
  "requestId" uuid NOT NULL, UNIQUE ("ownerId","requestId"),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('jpg','png','webp','txt','pdf','docx','xlsx','pptx')),
  bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 10485760),
  received timestamptz, checksum text CHECK (checksum ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN
    ('reserved','uploading','queued','scanning','ready','attached','rejected','expired','withdrawn')),
  created timestamptz NOT NULL DEFAULT clock_timestamp(), expires timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
  lease uuid, due timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved timestamptz, artifacts jsonb, reason text,
  "messageId" uuid, ordinal smallint, published timestamptz, cleaned timestamptz,
  FOREIGN KEY ("roomId","ownerId") REFERENCES chat_room_member("roomId","identityId"),
  FOREIGN KEY ("messageId","roomId") REFERENCES chat_room_message(id,"roomId"),
  UNIQUE ("messageId",ordinal),
  CHECK ((status IN ('attached','withdrawn'))=("messageId" IS NOT NULL)),
  CHECK (("messageId" IS NULL AND ordinal IS NULL AND published IS NULL)
      OR ("messageId" IS NOT NULL AND ordinal IS NOT NULL AND ordinal BETWEEN 1 AND 3 AND published IS NOT NULL)),
  CHECK ((received IS NULL)=(checksum IS NULL)),
  CHECK (status NOT IN ('queued','scanning','ready','attached','withdrawn') OR checksum IS NOT NULL),
  CHECK (status NOT IN ('ready','attached','withdrawn') OR
     (approved IS NOT NULL AND artifacts IS NOT NULL AND artifacts ? 'download'
       AND (kind NOT IN ('jpg','png','webp') OR artifacts ?& ARRAY['preview','thumb']))),
  CHECK (cleaned IS NULL OR status IN ('expired','rejected'))
);
CREATE INDEX chat_attachment_owner ON chat_room_attachment("ownerId",created DESC);
CREATE INDEX chat_attachment_queue ON chat_room_attachment(due,id) WHERE status IN ('queued','scanning');
CREATE INDEX chat_attachment_expiry ON chat_room_attachment(expires) WHERE "messageId" IS NULL AND cleaned IS NULL;
CREATE INDEX chat_attachment_filename ON chat_room_attachment USING gin(to_tsvector('simple'::regconfig,name||' '||replace(name,'.',' '))) WHERE status='attached';
CREATE TABLE chat_attachment_rate_limit (
  "ownerId" uuid NOT NULL REFERENCES messaging_identity(id), action text NOT NULL,
  until_at timestamptz NOT NULL, requests integer NOT NULL CHECK (requests>0),
  PRIMARY KEY ("ownerId",action)
);
REVOKE ALL ON chat_room_attachment,chat_attachment_rate_limit FROM PUBLIC;

ALTER TABLE chat_room_message DROP CONSTRAINT chat_room_message_body_check,
  ADD COLUMN "attachmentIds" uuid[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT chat_message_attachment_count CHECK (cardinality("attachmentIds") BETWEEN 0 AND 3),
  ADD CONSTRAINT chat_room_message_body_check CHECK
    ((char_length(body) BETWEEN 1 AND 10000 AND messaging_trim(body)<>'')
      OR (body='' AND cardinality("attachmentIds")>0));

CREATE FUNCTION chat_guard_attachment() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.status='reserved' AND NEW.checksum IS NULL AND NEW.artifacts IS NULL AND NEW.approved IS NULL
        AND NEW.expires>NEW.created AND NEW.expires<=NEW.created+interval '2 hours' THEN RETURN NEW; END IF;
  ELSIF TG_OP='UPDATE' THEN
    IF (NEW.id,NEW."roomId",NEW."ownerId",NEW.admission,NEW."sessionHash",NEW."requestId",NEW.name,NEW.kind,NEW.bytes,NEW.created,NEW.expires)
       IS DISTINCT FROM
       (OLD.id,OLD."roomId",OLD."ownerId",OLD.admission,OLD."sessionHash",OLD."requestId",OLD.name,OLD.kind,OLD.bytes,OLD.created,OLD.expires)
       OR (NEW.checksum IS DISTINCT FROM OLD.checksum AND NOT (OLD.status='uploading' AND NEW.status='queued'))
       OR ((NEW.artifacts,NEW.approved) IS DISTINCT FROM (OLD.artifacts,OLD.approved)
         AND NOT (OLD.status='scanning' AND NEW.status='ready'))
    THEN RAISE EXCEPTION 'immutable attachment' USING ERRCODE='23514'; END IF;
    IF NEW.received IS DISTINCT FROM OLD.received THEN RAISE EXCEPTION 'immutable receipt' USING ERRCODE='23514'; END IF;
    IF OLD.status='uploading' AND NEW.status='queued' THEN NEW.received=clock_timestamp(); END IF;
    IF OLD.status='attached' AND NEW.status='withdrawn' THEN
      -- Invalidate the existing authorised content projection without publishing file metadata.
      PERFORM pg_notify('tutorseekers_realtime',json_build_object('version',1,'eventId',gen_random_uuid(),
        'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'type','chat.room.message_edited','roomId',OLD."roomId",'messageId',OLD."messageId")::text);
    END IF;
    IF (OLD.status='reserved' AND NEW.status='uploading')
      OR (OLD.status='uploading' AND NEW.status='queued')
      OR (OLD.status IN ('queued','scanning') AND NEW.status='scanning')
      OR (OLD.status='scanning' AND NEW.status IN ('ready','queued'))
      OR (OLD.status='ready' AND NEW.status='attached' AND pg_trigger_depth()=2
          AND OLD.expires>clock_timestamp())
      OR (OLD.status='attached' AND NEW.status='withdrawn' AND
          (OLD."messageId",OLD.ordinal,OLD.published) IS NOT DISTINCT FROM (NEW."messageId",NEW.ordinal,NEW.published))
      OR (OLD.status NOT IN ('attached','withdrawn','expired','rejected') AND NEW.status IN ('expired','rejected'))
      OR (OLD.status IN ('expired','rejected') AND NEW.status=OLD.status)
    THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'invalid attachment transition' USING ERRCODE='23514';
END $$;
CREATE TRIGGER chat_attachment_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_attachment
  FOR EACH ROW EXECUTE FUNCTION chat_guard_attachment();

-- Direct inserts must meet the same atomicity and original-admission rules.
CREATE FUNCTION chat_attach_message() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE linked integer; total bigint;
BEGIN
  EXECUTE format('WITH linked AS (
    UPDATE %I.chat_room_attachment a SET status=''attached'', "messageId"=$1,
       ordinal=u.n, published=clock_timestamp()
    FROM unnest($2) WITH ORDINALITY u(id,n), %I.chat_room_member m
    WHERE a.id=u.id AND a.status=''ready'' AND a."roomId"=$3 AND a."ownerId"=$4
      AND m."roomId"=$3 AND m."identityId"=$4 AND m."joinedAt"=a.admission
      AND a.expires>clock_timestamp() RETURNING a.bytes)
    SELECT count(*),sum(bytes) FROM linked',TG_TABLE_SCHEMA,TG_TABLE_SCHEMA)
  INTO linked,total USING NEW.id,NEW."attachmentIds",NEW."roomId",NEW."senderIdentityId";
  IF linked<>cardinality(NEW."attachmentIds") OR total>26214400 THEN
    RAISE EXCEPTION 'invalid attachment set' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_message_attachments AFTER INSERT ON chat_room_message FOR EACH ROW
  WHEN (cardinality(NEW."attachmentIds")>0) EXECUTE FUNCTION chat_attach_message();
REVOKE EXECUTE ON FUNCTION chat_guard_attachment(),chat_attach_message() FROM PUBLIC;
