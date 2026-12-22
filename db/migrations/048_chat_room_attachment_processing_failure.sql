-- One immutable terminal outcome per existing attachment. The quota reason
-- and the mutable cleanup lease are deliberately independent of these fields.
ALTER TABLE chat_room_attachment
  ADD COLUMN "processingFailure" text,
  ADD COLUMN "failureOccurredAt" timestamptz,
  ADD COLUMN "failureRecordedAt" timestamptz,
  ADD CONSTRAINT chat_attachment_failure_shape CHECK (
    ("processingFailure" IS NULL AND "failureOccurredAt" IS NULL AND "failureRecordedAt" IS NULL)
    OR ("processingFailure" IS NOT NULL AND "failureOccurredAt" IS NOT NULL
      AND "failureRecordedAt" IS NOT NULL AND "failureOccurredAt"<="failureRecordedAt"
      AND ((status='rejected' AND "processingFailure"='retry_exhausted')
        OR (status='expired' AND "processingFailure" IN ('final_lease_expired','processing_deadline_exceeded'))))
  );

-- Only the worker sets the cause. A status-only cancellation never does.
-- The database validates the old lease and supplies both clocks. Updating
-- due during physical deletion must never move either timestamp.
CREATE FUNCTION chat_record_attachment_failure() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  recorded timestamptz := clock_timestamp();
BEGIN
  IF OLD."processingFailure" IS NOT NULL OR NEW."failureOccurredAt" IS NOT NULL
      OR NEW."failureRecordedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'immutable processing outcome' USING ERRCODE='23514';
  END IF;
  IF NEW."processingFailure" IS NULL THEN RETURN NEW; END IF;
  IF NEW."processingFailure"='retry_exhausted' AND OLD.status='scanning'
      AND OLD.attempts=3 AND NEW.status='rejected' AND NEW.reason='service' THEN
    NEW."failureOccurredAt"=recorded;
  ELSIF NEW."processingFailure"='final_lease_expired' AND OLD.status='scanning'
      AND OLD.attempts=3 AND OLD.due<=recorded AND NEW.status='expired' THEN
    NEW."failureOccurredAt"=OLD.due;
  ELSIF NEW."processingFailure"='processing_deadline_exceeded' AND OLD.status IN ('queued','scanning')
      AND OLD.expires<=recorded AND NEW.status='expired' THEN
    NEW."failureOccurredAt"=OLD.expires;
  ELSE
    RAISE EXCEPTION 'invalid processing outcome' USING ERRCODE='23514';
  END IF;
  NEW."failureRecordedAt"=recorded;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION chat_record_attachment_failure() FROM PUBLIC;
CREATE TRIGGER chat_attachment_record_failure
  BEFORE UPDATE OF "processingFailure","failureOccurredAt","failureRecordedAt" ON chat_room_attachment
  FOR EACH ROW EXECUTE FUNCTION chat_record_attachment_failure();

CREATE INDEX chat_attachment_recent_failure ON chat_room_attachment ("failureRecordedAt")
  WHERE "failureRecordedAt" IS NOT NULL;
