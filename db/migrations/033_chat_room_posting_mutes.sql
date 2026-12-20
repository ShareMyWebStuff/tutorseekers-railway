-- Posting authority is independent of membership admission and notification
-- preferences. Three durable authority slots survive departure/reinstatement.
CREATE TABLE chat_room_posting_mute (
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "identityId" uuid NOT NULL REFERENCES messaging_identity(id),
  authority text NOT NULL CHECK (authority IN ('room_moderator','room_owner','platform_admin')),
  "imposedByIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "imposedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expiresAt" timestamptz,
  "reasonCode" text NOT NULL CHECK ("reasonCode" IN ('harassment','abusive_behaviour','inappropriate_content','spam','disruptive_behaviour','repeated_rule_violations','safeguarding_concern','administrative_correction','other')),
  "revokedAt" timestamptz,
  "revokedByIdentityId" uuid REFERENCES messaging_identity(id),
  version bigint NOT NULL DEFAULT 0 CHECK (version>=0),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY ("roomId","identityId",authority),
  FOREIGN KEY ("roomId","identityId") REFERENCES chat_room_member("roomId","identityId"),
  CHECK (("revokedAt" IS NULL)=("revokedByIdentityId" IS NULL)),
  CHECK ("imposedByIdentityId"<>"identityId"),
  CHECK ("revokedByIdentityId" IS NULL OR "revokedByIdentityId"<>"identityId"),
  CHECK ("reasonCode"<>'safeguarding_concern' OR authority='platform_admin'),
  CHECK ("expiresAt" IS NULL OR "expiresAt">"imposedAt")
);
CREATE INDEX chat_room_posting_mute_effective_idx ON chat_room_posting_mute("roomId","identityId")
  INCLUDE ("expiresAt",authority,version) WHERE "revokedAt" IS NULL;

CREATE FUNCTION chat_room_guard_posting_mute() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE room_owner uuid;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Posting moderation history is retained.'; END IF;
  -- A physical no-op room write keeps configuration/CAS/sequence unchanged,
  -- but makes old REPEATABLE READ snapshots serialize rather than miss a
  -- newly committed mute after waiting for this common lock. The existing
  -- room guard preserves metadata and its configuration notifier stays quiet.
  EXECUTE format('UPDATE %I.chat_room SET "nextMessageSequence"="nextMessageSequence" WHERE id=$1 RETURNING "ownerIdentityId"',TG_TABLE_SCHEMA) INTO room_owner USING NEW."roomId";
  IF room_owner IS NOT DISTINCT FROM NEW."identityId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Compulsory owner membership is protected.'; END IF;
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW."roomId",NEW."identityId",NEW.authority,NEW."createdAt") IS DISTINCT FROM ROW(OLD."roomId",OLD."identityId",OLD.authority,OLD."createdAt") THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Posting mute identity and captured authority are immutable.';
    END IF;
    NEW.version:=OLD.version+1;
    IF NEW."revokedByIdentityId" IS NOT NULL THEN
      IF OLD."revokedAt" IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Posting mute is already revoked.'; END IF;
      IF ROW(NEW."imposedByIdentityId",NEW."expiresAt",NEW."reasonCode") IS DISTINCT FROM ROW(OLD."imposedByIdentityId",OLD."expiresAt",OLD."reasonCode") THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Revocation cannot replace the imposed mute.';
      END IF;
      NEW."imposedAt":=OLD."imposedAt"; NEW."revokedAt":=clock_timestamp();
    ELSE
      NEW."imposedAt":=clock_timestamp(); NEW."revokedAt":=NULL;
    END IF;
  ELSE
    IF NEW."revokedByIdentityId" IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A posting mute starts imposed.'; END IF;
    NEW.version:=0; NEW."createdAt":=clock_timestamp(); NEW."imposedAt":=NEW."createdAt"; NEW."revokedAt":=NULL;
  END IF;
  NEW."updatedAt":=clock_timestamp(); RETURN NEW;
END $$;
CREATE TRIGGER chat_room_posting_mute_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_posting_mute
FOR EACH ROW EXECUTE FUNCTION chat_room_guard_posting_mute();

-- This additional guard covers old web/internal SQL creation paths as well as
-- the new canonical policy. The common room lock orders sends against mutes.
CREATE FUNCTION chat_room_guard_posting_message() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE muted boolean;
BEGIN
  EXECUTE format('SELECT id FROM %I.chat_room WHERE id=$1 FOR UPDATE',TG_TABLE_SCHEMA) USING NEW."roomId";
  EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.chat_room_posting_mute WHERE "roomId"=$1 AND "identityId"=$2 AND "revokedAt" IS NULL AND ("expiresAt" IS NULL OR "expiresAt">clock_timestamp()))',TG_TABLE_SCHEMA)
    INTO muted USING NEW."roomId",NEW."senderIdentityId";
  IF muted THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat posting permission is unavailable.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_000_posting_message_guard BEFORE INSERT ON chat_room_message
FOR EACH ROW EXECUTE FUNCTION chat_room_guard_posting_message();

ALTER TABLE chat_room_audit_event DROP CONSTRAINT "chat_room_audit_event_eventType_check";
ALTER TABLE chat_room_audit_event ADD CONSTRAINT "chat_room_audit_event_eventType_check" CHECK ("eventType" IN (
  'room_created','room_updated','room_status_changed','member_added','member_status_changed','member_role_changed',
  'restriction_imposed','restriction_strengthened','restriction_cleared','membership_restored','moderator_assigned','moderator_removed','membership_removed','voluntary_departure','membership_integrity_corrected',
  'membership_requested','membership_request_cancelled','membership_request_approved','membership_request_declined',
  'invitation_created','invitation_accepted','invitation_declined','invitation_revoked','invitation_expired','membership_workflow_resolved','membership_workflow_invalidated',
  'posting_mute_applied','posting_mute_extended','posting_mute_revoked'));

-- Reuse protected 015B receipts without relaxing their membership invariants.
ALTER TABLE chat_room_member_moderation_operation DROP CONSTRAINT chat_room_member_moderation_operation_action_check;
ALTER TABLE chat_room_member_moderation_operation ADD CONSTRAINT chat_room_member_moderation_operation_action_check
  CHECK (action IN ('remove','restrict','ban','clear','reinstate','posting_mute_applied','posting_mute_extended','posting_mute_revoked'));
DO $$ DECLARE item record; BEGIN
  FOR item IN SELECT conname FROM pg_constraint WHERE conrelid='chat_room_member_moderation_operation'::regclass
    AND contype='c' AND pg_get_constraintdef(oid) LIKE '%"resultingVersion" > "previousVersion"%' LOOP
    EXECUTE format('ALTER TABLE chat_room_member_moderation_operation DROP CONSTRAINT %I',item.conname);
  END LOOP;
END $$;
ALTER TABLE chat_room_member_moderation_operation
  ADD COLUMN "postingMuteVersion" bigint CHECK ("postingMuteVersion">=0),
  ADD COLUMN "previousPostingMute" jsonb,
  ADD COLUMN "resultingPostingMute" jsonb,
  ADD COLUMN "durationOption" text CHECK ("durationOption" IN ('5_minutes','15_minutes','1_hour','8_hours','24_hours','7_days','indefinite')),
  ADD COLUMN "postingMuteExpiresAt" timestamptz,
  ADD CONSTRAINT chat_room_moderation_operation_version CHECK (
    (action IN ('remove','restrict','ban','clear','reinstate') AND "resultingVersion">"previousVersion" AND "postingMuteVersion" IS NULL)
    OR (action IN ('posting_mute_applied','posting_mute_extended','posting_mute_revoked') AND "resultingVersion"="previousVersion"
      AND "resultingGeneration"="previousGeneration" AND "previousStatus"="resultingStatus" AND "postingMuteVersion" IS NOT NULL
      AND "previousPostingMute" IS NOT NULL AND "resultingPostingMute" IS NOT NULL
      AND jsonb_typeof("previousPostingMute")='object' AND jsonb_typeof("resultingPostingMute")='object'
      AND (action='posting_mute_revoked' OR "durationOption" IS NOT NULL)));

CREATE OR REPLACE FUNCTION chat_room_guard_member_moderation_operation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE matching integer; owner_id uuid; valid_member boolean; canonical_event boolean; valid_mute boolean;
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Membership moderation evidence is append only.'; END IF;
  IF cardinality(NEW."auditIds")<>(SELECT count(DISTINCT audit_id) FROM unnest(NEW."auditIds") audit_id) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Membership moderation requires distinct canonical audit references.';
  END IF;
  EXECUTE format('SELECT "ownerIdentityId" FROM %I.chat_room WHERE id=$1',TG_TABLE_SCHEMA) INTO owner_id USING NEW."roomId";
  IF owner_id IS NOT DISTINCT FROM NEW."targetIdentityId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Compulsory owner membership is protected.'; END IF;
  EXECUTE format('SELECT "membershipStatus"=$3 AND "membershipGeneration"=$4 AND version=$5 AND "restrictionRevision"=$6 AND "joinedAt"=$7 FROM %I.chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',TG_TABLE_SCHEMA)
    INTO valid_member USING NEW."roomId",NEW."targetIdentityId",NEW."resultingStatus",NEW."resultingGeneration",NEW."resultingVersion",NEW."resultingRestrictionRevision",NEW."resultingAdmission";
  IF valid_member IS NOT TRUE THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Membership moderation receipt must match committed canonical state.'; END IF;
  IF NEW.action IN ('posting_mute_applied','posting_mute_extended','posting_mute_revoked') THEN
    EXECUTE format('SELECT version=$4 AND "expiresAt" IS NOT DISTINCT FROM $5 AND ("revokedAt" IS NOT NULL)=$6 FROM %I.chat_room_posting_mute WHERE "roomId"=$1 AND "identityId"=$2 AND authority=$3',TG_TABLE_SCHEMA)
      INTO valid_mute USING NEW."roomId",NEW."targetIdentityId",NEW."restrictionAuthority",NEW."postingMuteVersion",NEW."postingMuteExpiresAt",NEW.action='posting_mute_revoked';
    IF valid_mute IS NOT TRUE THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Posting moderation receipt must match its authority layer.'; END IF;
    EXECUTE format('SELECT count(*)::int FROM %I.chat_room_audit_event WHERE id=ANY($1) AND "roomId"=$2 AND "actorIdentityId"=$3 AND "targetIdentityId"=$4 AND "eventType"=$5',TG_TABLE_SCHEMA)
      INTO matching USING NEW."auditIds",NEW."roomId",NEW."actorIdentityId",NEW."targetIdentityId",NEW.action;
    IF matching<>cardinality(NEW."auditIds") THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Posting moderation requires matching canonical audit evidence.'; END IF;
  ELSE
    EXECUTE format('SELECT count(*)::int,bool_or("eventType" IN (''restriction_imposed'',''restriction_strengthened'',''restriction_cleared'',''membership_restored'')) FROM %I.chat_room_audit_event WHERE id=ANY($1) AND "roomId"=$2 AND "actorIdentityId"=$3 AND "targetIdentityId"=$4',TG_TABLE_SCHEMA)
      INTO matching,canonical_event USING NEW."auditIds",NEW."roomId",NEW."actorIdentityId",NEW."targetIdentityId";
    IF matching<>cardinality(NEW."auditIds") OR canonical_event IS NOT TRUE THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Membership moderation requires matching canonical audit evidence.'; END IF;
  END IF;
  NEW."createdAt":=clock_timestamp(); RETURN NEW;
END $$;

-- Exact posting-only invalidation leaves reading, occupancy and notification
-- authority intact. Deploy compatible realtime listeners before enabling UI.
CREATE FUNCTION chat_room_live_posting_changed() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE affected_user text; payload jsonb;
BEGIN
  EXECUTE format('SELECT "userId" FROM %I.messaging_identity WHERE id=$1',TG_TABLE_SCHEMA) INTO affected_user USING NEW."identityId";
  IF affected_user IS NULL THEN RETURN NEW; END IF;
  payload:=jsonb_build_object('version',1,'eventId',gen_random_uuid()::text,'type','chat.room.posting_changed','roomId',NEW."roomId"::text,'userId',affected_user,
    'occurredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  IF octet_length(payload::text)<=2048 THEN PERFORM pg_notify('tutorseekers_realtime',payload::text);
  ELSE
    -- Never drop a valid large account's authority fence. Legacy conservative
    -- access invalidation is the bounded fallback, as in migration 029.
    EXECUTE format('SELECT %I.chat_room_publish_live_change($1,$2)',TG_TABLE_SCHEMA) USING 'chat.room.access_changed',NEW."roomId";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chat_room_posting_mute_changed AFTER INSERT OR UPDATE ON chat_room_posting_mute
FOR EACH ROW EXECUTE FUNCTION chat_room_live_posting_changed();
REVOKE ALL ON TABLE chat_room_posting_mute FROM PUBLIC;
REVOKE ALL ON FUNCTION chat_room_guard_posting_mute(),chat_room_guard_posting_message(),chat_room_live_posting_changed() FROM PUBLIC;
