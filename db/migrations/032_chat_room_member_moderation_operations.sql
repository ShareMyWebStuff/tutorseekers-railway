-- Protected reasons and durable request receipts supplement the existing
-- canonical membership audit. No membership/restriction lifecycle is added.
CREATE TABLE chat_room_member_moderation_operation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "targetIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "actorIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  authority text NOT NULL CHECK (authority IN ('room_moderator','room_owner','platform_admin')),
  action text NOT NULL CHECK (action IN ('remove','restrict','ban','clear','reinstate')),
  "reasonCode" text NOT NULL CHECK ("reasonCode" IN ('harassment','abusive_behaviour','inappropriate_content','spam','disruptive_behaviour','repeated_rule_violations','safeguarding_concern','administrative_correction','other')),
  "protectedNotes" text CHECK (char_length("protectedNotes") BETWEEN 1 AND 2000 AND messaging_trim("protectedNotes")<>''),
  "clientActionId" uuid NOT NULL,
  "requestFingerprint" text NOT NULL CHECK ("requestFingerprint" ~ '^[a-f0-9]{64}$'),
  "restrictionAuthority" text CHECK ("restrictionAuthority" IN ('room_moderator','room_owner','platform_admin')),
  "previousStatus" text NOT NULL CHECK ("previousStatus" IN ('active','left','removed','restricted','banned')),
  "resultingStatus" text NOT NULL CHECK ("resultingStatus" IN ('active','left','removed','restricted','banned')),
  "previousGeneration" bigint NOT NULL CHECK ("previousGeneration">=0),
  "resultingGeneration" bigint NOT NULL CHECK ("resultingGeneration">="previousGeneration"),
  "previousVersion" bigint NOT NULL CHECK ("previousVersion">=0),
  "resultingVersion" bigint NOT NULL CHECK ("resultingVersion">"previousVersion"),
  "resultingRestrictionRevision" bigint NOT NULL CHECK ("resultingRestrictionRevision">=0),
  "resultingAdmission" timestamptz NOT NULL,
  "auditIds" uuid[] NOT NULL CHECK (cardinality("auditIds") BETWEEN 1 AND 8),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY ("roomId","targetIdentityId") REFERENCES chat_room_member("roomId","identityId"),
  UNIQUE ("actorIdentityId","clientActionId"),
  CHECK ("actorIdentityId"<>"targetIdentityId"),
  CHECK ("reasonCode"<>'other' OR "protectedNotes" IS NOT NULL),
  CHECK ("reasonCode"<>'safeguarding_concern' OR authority='platform_admin')
);
CREATE UNIQUE INDEX chat_room_member_moderation_first_audit_idx ON chat_room_member_moderation_operation (("auditIds"[1]));
CREATE INDEX chat_room_member_moderation_target_idx ON chat_room_member_moderation_operation("roomId","targetIdentityId","createdAt" DESC,id DESC);

CREATE FUNCTION chat_room_guard_member_moderation_operation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE matching integer; owner_id uuid; valid_member boolean; canonical_event boolean;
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
  EXECUTE format('SELECT count(*)::int,bool_or("eventType" IN (''restriction_imposed'',''restriction_strengthened'',''restriction_cleared'',''membership_restored'')) FROM %I.chat_room_audit_event WHERE id=ANY($1) AND "roomId"=$2 AND "actorIdentityId"=$3 AND "targetIdentityId"=$4',TG_TABLE_SCHEMA)
    INTO matching,canonical_event USING NEW."auditIds",NEW."roomId",NEW."actorIdentityId",NEW."targetIdentityId";
  IF matching<>cardinality(NEW."auditIds") OR canonical_event IS NOT TRUE THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Membership moderation requires matching canonical audit evidence.'; END IF;
  NEW."createdAt":=clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER chat_room_member_moderation_operation_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_member_moderation_operation
FOR EACH ROW EXECUTE FUNCTION chat_room_guard_member_moderation_operation();
REVOKE ALL ON TABLE chat_room_member_moderation_operation FROM PUBLIC;
REVOKE ALL ON FUNCTION chat_room_guard_member_moderation_operation() FROM PUBLIC;
