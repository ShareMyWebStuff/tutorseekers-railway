-- Preserve the 046 guard, trigger binding and privileges. Only the event
-- kind changes. The listener targets eligible sessions before coalescing.
CREATE OR REPLACE FUNCTION chat_guard_attachment() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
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
        'type','chat.room.attachment_withdrawn','roomId',OLD."roomId",'messageId',OLD."messageId")::text);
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
