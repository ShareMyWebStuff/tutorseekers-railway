-- Ordinary removal keeps its action actor (039). Only the exact system
-- retirement below may omit the actor and carry this internal reason.
ALTER TABLE chat_room_audit_event
  DROP CONSTRAINT chat_room_audit_actor_required,
  DROP CONSTRAINT chat_room_audit_event_metadata_check,
  ADD CONSTRAINT chat_room_audit_actor_required CHECK ("actorIdentityId" IS NOT NULL
    OR "eventType"='membership_workflow_invalidated'
    OR ("eventType"='membership_integrity_corrected' AND metadata->>'source'='draft_integrity') IS TRUE
    OR ("eventType"='pin_retired' AND metadata='{"source":"case_protection"}'::jsonb AND "targetIdentityId" IS NULL)),
  ADD CONSTRAINT chat_room_audit_event_metadata_check CHECK (chat_room_audit_metadata_valid(metadata)
    OR ("eventType"='pin_retired' AND "actorIdentityId" IS NULL AND "targetIdentityId" IS NULL
        AND metadata='{"source":"case_protection"}'::jsonb));

-- Writers take the room lock before touching a case or pin. Reassert it for
-- SQL writers, failing closed on inversion instead of waiting behind a writer
-- which may already be waiting on this row. Use a fresh READ COMMITTED
-- snapshot after acquiring the lock for the cross-table check.
CREATE FUNCTION chat_room_guard_active_pin() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE unavailable boolean;
BEGIN
  IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    RAISE EXCEPTION USING ERRCODE='25000',MESSAGE='Room writes require a fresh read committed snapshot.';
  END IF;
  EXECUTE format('SELECT 1 FROM %I.chat_room WHERE id=$1 FOR UPDATE NOWAIT',TG_TABLE_SCHEMA) USING NEW."roomId";
  EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.chat_room_moderation_case
    WHERE "messageId"=$1 AND protected)',TG_TABLE_SCHEMA) INTO unavailable USING NEW."messageId";
  IF unavailable THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Message unavailable.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_active_pin_guard BEFORE INSERT OR UPDATE ON chat_room_message_pin
  FOR EACH ROW WHEN (NEW.active) EXECUTE FUNCTION chat_room_guard_active_pin();

-- The existing removal trigger and the new case trigger share the same
-- conditional transition. Only the winner can advance the revision and audit.
CREATE OR REPLACE FUNCTION chat_room_retire_pin() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE retired uuid; audit_id uuid; actor uuid; reason jsonb:='{}'; payload text;
BEGIN
  IF TG_TABLE_NAME='chat_room_moderation_case' AND TG_OP='UPDATE' THEN
    IF OLD.protected THEN RETURN NEW; END IF;
  END IF;
  IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    RAISE EXCEPTION USING ERRCODE='25000',MESSAGE='Room writes require a fresh read committed snapshot.';
  END IF;
  EXECUTE format('SELECT 1 FROM %I.chat_room WHERE id=$1 FOR UPDATE NOWAIT',TG_TABLE_SCHEMA) USING NEW."roomId";
  EXECUTE format('UPDATE %1$I.chat_room_message_pin SET active=false,
    revision=(SELECT max(revision)+1 FROM %1$I.chat_room_message_pin WHERE "roomId"=$1)
    WHERE "roomId"=$1 AND "messageId"=$2 AND active RETURNING "messageId"',TG_TABLE_SCHEMA)
    INTO retired USING NEW."roomId",NEW."messageId";
  IF retired IS NULL THEN
    -- A suppressed UPDATE (for example, a rejecting BEFORE trigger) is
    -- not a successful no-op when the active row still exists.
    EXECUTE format('SELECT "messageId" FROM %I.chat_room_message_pin
      WHERE "roomId"=$1 AND "messageId"=$2 AND active',TG_TABLE_SCHEMA)
      INTO retired USING NEW."roomId",NEW."messageId";
    IF retired IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Pin retirement failed.';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME='chat_room_message_moderation' THEN
    EXECUTE format('SELECT "actorIdentityId" FROM %I.chat_room_moderation_action WHERE id=$1',TG_TABLE_SCHEMA)
      INTO STRICT actor USING NEW."lastActionId";
  ELSE
    reason:='{"source":"case_protection"}';
  END IF;
  EXECUTE format('INSERT INTO %I.chat_room_audit_event ("roomId","actorIdentityId","eventType","pinMessageId",metadata)
    VALUES ($1,$2,''pin_retired'',$3,$4) RETURNING id',TG_TABLE_SCHEMA)
    INTO STRICT audit_id USING NEW."roomId",actor,NEW."messageId",reason;

  -- A removal already has a moderation invalidation. Protection alone
  -- leaves the original visible and needs the ordinary pin invalidation.
  IF actor IS NULL THEN
    payload:=json_build_object('version',1,'eventId',gen_random_uuid(),'type','chat.room.pins_changed',
      'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'roomId',NEW."roomId",'messageId',NEW."messageId")::text;
    PERFORM pg_notify('tutorseekers_realtime',payload);
  END IF;
  RETURN NEW;
END $$;
-- AFTER sees the final value assigned by the case guard, including updates
-- of category or status that never name the protected column.
CREATE TRIGGER chat_room_retire_protected_pin AFTER INSERT OR UPDATE ON chat_room_moderation_case
  FOR EACH ROW WHEN (NEW.protected) EXECUTE FUNCTION chat_room_retire_pin();
REVOKE ALL ON FUNCTION chat_room_guard_active_pin(),chat_room_retire_pin() FROM PUBLIC;

-- Migration-only work list in this schema so the same invoker trigger runs
-- with the same TG_TABLE_SCHEMA. Never rewrite cases to fire their triggers.
-- Scan only active candidates, in canonical room order, and drop the work
-- list before commit. No report, identity or message content is copied.
CREATE TABLE chat_room_pin_repair_041 ("roomId" uuid NOT NULL,"messageId" uuid NOT NULL);
CREATE TRIGGER chat_room_repair_protected_pin AFTER INSERT ON chat_room_pin_repair_041
  FOR EACH ROW EXECUTE FUNCTION chat_room_retire_pin();
INSERT INTO chat_room_pin_repair_041
  SELECT p."roomId",p."messageId" FROM chat_room_message_pin p
  JOIN chat_room_moderation_case c ON c."messageId"=p."messageId" AND c."roomId"=p."roomId"
  WHERE p.active AND c.protected ORDER BY p."roomId",p."messageId";
DROP TABLE chat_room_pin_repair_041;
