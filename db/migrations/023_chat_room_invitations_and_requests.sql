CREATE TABLE chat_room_membership_request (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "applicantIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined','cancelled','resolved')),
  "requestedAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  "decidedAt" timestamptz, "cancelledAt" timestamptz,
  "decidedByIdentityId" uuid REFERENCES messaging_identity(id),
  "originalGeneration" bigint, "originalVersion" bigint, "originalRestrictionRevision" bigint,
  "admittedGeneration" bigint, "admittedVersion" bigint,
  version bigint NOT NULL DEFAULT 0 CHECK (version>=0),
  CHECK (("originalGeneration" IS NULL AND "originalVersion" IS NULL AND "originalRestrictionRevision" IS NULL)
    OR ("originalGeneration" IS NOT NULL AND "originalVersion" IS NOT NULL AND "originalRestrictionRevision" IS NOT NULL AND "originalGeneration">=0 AND "originalVersion">=0 AND "originalRestrictionRevision">=0)),
  CHECK (("admittedGeneration" IS NULL AND "admittedVersion" IS NULL) OR ("admittedGeneration" IS NOT NULL AND "admittedVersion" IS NOT NULL AND "admittedGeneration">=0 AND "admittedVersion">=0)),
  CHECK ((status='pending')=("decidedAt" IS NULL)),
  CHECK ((status='cancelled')=("cancelledAt" IS NOT NULL)),
  CHECK ((status='approved')=("admittedGeneration" IS NOT NULL AND "admittedVersion" IS NOT NULL))
);
CREATE UNIQUE INDEX chat_room_request_pending_idx ON chat_room_membership_request ("roomId","applicantIdentityId") WHERE status='pending';
CREATE INDEX chat_room_request_applicant_idx ON chat_room_membership_request ("applicantIdentityId",id DESC);
CREATE INDEX chat_room_request_room_idx ON chat_room_membership_request ("roomId",status,id DESC);

CREATE TABLE chat_room_invitation (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "inviterIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "recipientIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','revoked','expired','resolved')),
  "createdAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(), "expiresAt" timestamptz NOT NULL,
  "decidedAt" timestamptz, "respondedAt" timestamptz, "revokedAt" timestamptz,
  "decidedByIdentityId" uuid REFERENCES messaging_identity(id),
  "originalGeneration" bigint, "originalVersion" bigint, "originalRestrictionRevision" bigint,
  "admittedGeneration" bigint, "admittedVersion" bigint,
  version bigint NOT NULL DEFAULT 0 CHECK (version>=0),
  CHECK ("inviterIdentityId"<>"recipientIdentityId"), CHECK ("expiresAt">"createdAt"),
  CHECK (("originalGeneration" IS NULL AND "originalVersion" IS NULL AND "originalRestrictionRevision" IS NULL)
    OR ("originalGeneration" IS NOT NULL AND "originalVersion" IS NOT NULL AND "originalRestrictionRevision" IS NOT NULL AND "originalGeneration">=0 AND "originalVersion">=0 AND "originalRestrictionRevision">=0)),
  CHECK (("admittedGeneration" IS NULL AND "admittedVersion" IS NULL) OR ("admittedGeneration" IS NOT NULL AND "admittedVersion" IS NOT NULL AND "admittedGeneration">=0 AND "admittedVersion">=0)),
  CHECK ((status='pending')=("decidedAt" IS NULL)),
  CHECK ((status IN ('accepted','declined'))=("respondedAt" IS NOT NULL)),
  CHECK ((status='revoked')=("revokedAt" IS NOT NULL)),
  CHECK ((status='accepted')=("admittedGeneration" IS NOT NULL AND "admittedVersion" IS NOT NULL))
);
CREATE UNIQUE INDEX chat_room_invitation_pending_idx ON chat_room_invitation ("roomId","recipientIdentityId") WHERE status='pending';
CREATE INDEX chat_room_invitation_recipient_idx ON chat_room_invitation ("recipientIdentityId",status,id DESC) INCLUDE ("expiresAt");
CREATE INDEX chat_room_invitation_room_idx ON chat_room_invitation ("roomId",status,id DESC);

CREATE TABLE chat_room_workflow_rate_limit (
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('workflow-read','workflow-write','workflow-invite')),
  "windowExpiresAt" timestamptz NOT NULL, "requestCount" integer NOT NULL CHECK ("requestCount">0),
  PRIMARY KEY ("userId",action)
);

ALTER TABLE chat_room_audit_event DROP CONSTRAINT "chat_room_audit_event_eventType_check";
ALTER TABLE chat_room_audit_event ADD CONSTRAINT "chat_room_audit_event_eventType_check" CHECK ("eventType" IN (
  'room_created','room_updated','room_status_changed','member_added','member_status_changed','member_role_changed',
  'restriction_imposed','restriction_strengthened','restriction_cleared','membership_restored','moderator_assigned','moderator_removed','membership_removed','voluntary_departure','membership_integrity_corrected',
  'membership_requested','membership_request_cancelled','membership_request_approved','membership_request_declined',
  'invitation_created','invitation_accepted','invitation_declined','invitation_revoked','invitation_expired','membership_workflow_resolved','membership_workflow_invalidated'));
ALTER TABLE chat_room_audit_event DROP CONSTRAINT chat_room_audit_actor_required;
ALTER TABLE chat_room_audit_event ADD CONSTRAINT chat_room_audit_actor_required CHECK ("actorIdentityId" IS NOT NULL
  OR "eventType"='membership_workflow_invalidated'
  OR ("eventType"='membership_integrity_corrected' AND metadata->>'source'='draft_integrity') IS TRUE);

CREATE FUNCTION chat_room_guard_workflow() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Room admission history is retained.'; END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'pending' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Room admission begins pending.'; END IF;
    NEW.version:=0;
    IF TG_TABLE_NAME='chat_room_membership_request' THEN NEW."requestedAt":=pg_catalog.clock_timestamp();
    ELSE NEW."createdAt":=pg_catalog.clock_timestamp(); END IF;
  ELSE
    IF OLD.status<>'pending' OR NEW.status='pending' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Room admission is already resolved.'; END IF;
    IF (pg_catalog.to_jsonb(NEW)-'status'-'version'-'decidedAt'-'cancelledAt'-'respondedAt'-'revokedAt'-'decidedByIdentityId'-'admittedGeneration'-'admittedVersion')
      IS DISTINCT FROM (pg_catalog.to_jsonb(OLD)-'status'-'version'-'decidedAt'-'cancelledAt'-'respondedAt'-'revokedAt'-'decidedByIdentityId'-'admittedGeneration'-'admittedVersion') THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Room admission provenance cannot change.';
    END IF;
    NEW.version:=OLD.version+1; NEW."decidedAt":=pg_catalog.clock_timestamp();
    IF TG_TABLE_NAME='chat_room_membership_request' THEN
      NEW."cancelledAt":=CASE WHEN NEW.status='cancelled' THEN NEW."decidedAt" ELSE NULL END;
    ELSE
      NEW."respondedAt":=CASE WHEN NEW.status IN ('accepted','declined') THEN NEW."decidedAt" ELSE NULL END;
      NEW."revokedAt":=CASE WHEN NEW.status='revoked' THEN NEW."decidedAt" ELSE NULL END;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER chat_room_request_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_membership_request FOR EACH ROW EXECUTE FUNCTION chat_room_guard_workflow();
CREATE TRIGGER chat_room_invitation_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_invitation FOR EACH ROW EXECUTE FUNCTION chat_room_guard_workflow();

-- A completed eligibility revocation is durable even if the account is later
-- restored. This system event records invalidation, not a human decision.
-- No room lock or membership change is introduced into account updates.
CREATE FUNCTION chat_room_invalidate_workflows() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE identity_id uuid; account_id text; changed boolean;
BEGIN
  IF TG_TABLE_NAME='user' THEN
    account_id:=NEW.id;
    changed:=NEW.role IS DISTINCT FROM OLD.role OR (NEW.banned IS TRUE AND (NEW."banExpires" IS NULL OR NEW."banExpires">pg_catalog.clock_timestamp()));
  ELSE
    account_id:=NEW."userId";
    changed:=ROW(NEW."ageCategory",NEW."messagingStatus",NEW."tutorVerificationStatus") IS DISTINCT FROM ROW(OLD."ageCategory",OLD."messagingStatus",OLD."tutorVerificationStatus")
      AND (NEW."ageCategory"<>'adult' OR NEW."messagingStatus"<>'enabled' OR (OLD."tutorVerificationStatus"='verified' AND NEW."tutorVerificationStatus"<>'verified'));
  END IF;
  IF NOT changed THEN RETURN NEW; END IF;
  EXECUTE pg_catalog.format('SELECT id FROM %I.messaging_identity WHERE "userId"=$1',TG_TABLE_SCHEMA) INTO identity_id USING account_id;
  IF identity_id IS NULL THEN RETURN NEW; END IF;
  EXECUTE pg_catalog.format('WITH invalidated AS (
    UPDATE %1$I.chat_room_membership_request SET status=''resolved'' WHERE status=''pending'' AND ("applicantIdentityId"=$1 OR "roomId" IN (SELECT id FROM %1$I.chat_room WHERE "ownerIdentityId"=$1)) RETURNING "roomId","applicantIdentityId"
  ) INSERT INTO %1$I.chat_room_audit_event ("roomId","actorIdentityId","eventType","targetIdentityId") SELECT "roomId",NULL,''membership_workflow_invalidated'',"applicantIdentityId" FROM invalidated',TG_TABLE_SCHEMA) USING identity_id;
  EXECUTE pg_catalog.format('WITH invalidated AS (
    UPDATE %1$I.chat_room_invitation SET status=''resolved'' WHERE status=''pending'' AND ("recipientIdentityId"=$1 OR "inviterIdentityId"=$1 OR "roomId" IN (SELECT id FROM %1$I.chat_room WHERE "ownerIdentityId"=$1)) RETURNING "roomId","recipientIdentityId"
  ) INSERT INTO %1$I.chat_room_audit_event ("roomId","actorIdentityId","eventType","targetIdentityId") SELECT "roomId",NULL,''membership_workflow_invalidated'',"recipientIdentityId" FROM invalidated',TG_TABLE_SCHEMA) USING identity_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER chat_room_workflow_account_guard AFTER UPDATE OF role,banned,"banExpires" ON "user" FOR EACH ROW EXECUTE FUNCTION chat_room_invalidate_workflows();
CREATE TRIGGER chat_room_workflow_profile_guard AFTER UPDATE OF "ageCategory","messagingStatus","tutorVerificationStatus" ON messaging_profile FOR EACH ROW EXECUTE FUNCTION chat_room_invalidate_workflows();
REVOKE ALL ON chat_room_membership_request,chat_room_invitation,chat_room_workflow_rate_limit FROM PUBLIC;
REVOKE ALL ON FUNCTION chat_room_guard_workflow(),chat_room_invalidate_workflows() FROM PUBLIC;
