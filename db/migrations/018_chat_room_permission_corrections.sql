-- Restriction authority is historical data, independent of an actor's current
-- account or room role. Each authority owns one independently clearable layer.
-- Dynamic actor authorization remains in the canonical, locked server domain.
ALTER TABLE chat_room_member ADD COLUMN "restrictionRevision" bigint NOT NULL DEFAULT 0
  CHECK ("restrictionRevision">=0);

CREATE TABLE chat_room_restriction (
  "roomId" uuid NOT NULL,
  "identityId" uuid NOT NULL,
  authority text NOT NULL CHECK (authority IN ('platform_admin','room_owner','room_moderator')),
  "restrictionStatus" text NOT NULL CHECK ("restrictionStatus" IN ('removed','restricted','banned')),
  "imposedByIdentityId" uuid REFERENCES messaging_identity(id),
  "imposedAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  source text NOT NULL DEFAULT 'canonical' CHECK (source IN ('canonical','legacy_unknown','draft_integrity')),
  active boolean NOT NULL DEFAULT true,
  "clearedByIdentityId" uuid REFERENCES messaging_identity(id),
  "clearedAt" timestamptz,
  version bigint NOT NULL DEFAULT 0 CHECK (version>=0),
  "createdAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY ("roomId","identityId",authority),
  FOREIGN KEY ("roomId","identityId") REFERENCES chat_room_member("roomId","identityId"),
  CHECK (source<>'canonical' OR "imposedByIdentityId" IS NOT NULL),
  CHECK ((active AND "clearedByIdentityId" IS NULL AND "clearedAt" IS NULL)
    OR (NOT active AND "clearedByIdentityId" IS NOT NULL AND "clearedAt" IS NOT NULL))
);
CREATE INDEX chat_room_restriction_active_idx ON chat_room_restriction ("roomId","identityId")
  INCLUDE (authority,"restrictionStatus") WHERE active;

-- Unknown history is never interpreted as a weaker moderator decision. Do this
-- before synchronization triggers exist: old cursor/generation/version values
-- are retained exactly, including already inactive memberships.
INSERT INTO chat_room_restriction ("roomId","identityId",authority,"restrictionStatus",source)
  SELECT "roomId","identityId",'platform_admin',"membershipStatus",'legacy_unknown'
  FROM chat_room_member WHERE "membershipStatus" IN ('removed','restricted','banned');

CREATE OR REPLACE FUNCTION chat_room_audit_metadata_valid(value jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
DECLARE item record;
BEGIN
  IF pg_catalog.jsonb_typeof(value)<>'object' THEN RETURN false; END IF;
  FOR item IN SELECT * FROM pg_catalog.jsonb_each(value) LOOP
    IF pg_catalog.jsonb_typeof(item.value)<>'string' THEN RETURN false; END IF;
    IF item.key IN ('previousRole','role') THEN
      IF (item.value#>>'{}') NOT IN ('member','moderator') THEN RETURN false; END IF;
    ELSIF item.key IN ('previousStatus','status') THEN
      IF (item.value#>>'{}') NOT IN ('draft','active','locked','archived','suspended','left','removed','restricted','banned') THEN RETURN false; END IF;
    ELSIF item.key IN ('authority','previousAuthority','newAuthority') THEN
      IF (item.value#>>'{}') NOT IN ('platform_admin','room_owner','room_moderator') THEN RETURN false; END IF;
    ELSIF item.key IN ('restrictionStatus','previousRestrictionStatus') THEN
      IF (item.value#>>'{}') NOT IN ('removed','restricted','banned') THEN RETURN false; END IF;
    ELSIF item.key='source' THEN
      IF (item.value#>>'{}') NOT IN ('canonical','legacy_unknown','draft_integrity') THEN RETURN false; END IF;
    ELSE RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;
ALTER TABLE chat_room_audit_event DROP CONSTRAINT "chat_room_audit_event_eventType_check";
ALTER TABLE chat_room_audit_event ADD CONSTRAINT "chat_room_audit_event_eventType_check"
  CHECK ("eventType" IN ('room_created','room_updated','room_status_changed','member_added','member_status_changed','member_role_changed',
    'restriction_imposed','restriction_strengthened','restriction_cleared','membership_restored',
    'moderator_assigned','moderator_removed','membership_removed','voluntary_departure','membership_integrity_corrected'));
ALTER TABLE chat_room_audit_event ALTER COLUMN "actorIdentityId" DROP NOT NULL;
ALTER TABLE chat_room_audit_event ADD CONSTRAINT chat_room_audit_actor_required
  CHECK ("actorIdentityId" IS NOT NULL OR ("eventType"='membership_integrity_corrected'
    AND metadata->>'source'='draft_integrity') IS TRUE);

CREATE OR REPLACE FUNCTION chat_room_guard_member() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE room_next bigint; room_owner uuid; room_status text; room_expiry timestamptz;
  capacity integer; active_members bigint; existing_read boolean; rejoining boolean;
  changed boolean; effective_status text; pure_cursor boolean;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat membership history cannot be hard deleted.'; END IF;
  -- This decision comes only from the actual OLD/NEW rows. A caller flag or
  -- session setting cannot turn a membership, restriction or history-boundary
  -- mutation into a compatible cursor write. Database timestamps are managed
  -- below, regardless of supplied values. Canonical cursor transactions first
  -- take the room SHARE lock, then lock their own membership row FOR UPDATE.
  pure_cursor:=TG_OP='UPDATE' AND NEW."lastReadSequence" IS DISTINCT FROM OLD."lastReadSequence"
    AND ROW(NEW."roomId",NEW."identityId",NEW."membershipRole",NEW."membershipStatus",NEW."joinedAt",NEW."leftAt",
      NEW."membershipGeneration",NEW.version,NEW."restrictionRevision",NEW."historyStartSequence",NEW."createdAt")
    IS NOT DISTINCT FROM ROW(OLD."roomId",OLD."identityId",OLD."membershipRole",OLD."membershipStatus",OLD."joinedAt",OLD."leftAt",
      OLD."membershipGeneration",OLD.version,OLD."restrictionRevision",OLD."historyStartSequence",OLD."createdAt");
  EXECUTE pg_catalog.format('SELECT "nextMessageSequence","ownerIdentityId",status,"expiresAt","maxMembers" FROM %I.chat_room WHERE id=$1 FOR %s',
      TG_TABLE_SCHEMA,CASE WHEN pure_cursor THEN 'SHARE' ELSE 'UPDATE' END)
    INTO room_next,room_owner,room_status,room_expiry,capacity USING NEW."roomId";
  IF room_next IS NULL THEN RAISE EXCEPTION USING ERRCODE='23503',MESSAGE='Chat room membership requires its room.'; END IF;
  EXECUTE pg_catalog.format('SELECT "restrictionStatus" FROM %I.chat_room_restriction WHERE "roomId"=$1 AND "identityId"=$2 AND active ORDER BY CASE "restrictionStatus" WHEN ''banned'' THEN 3 WHEN ''restricted'' THEN 2 ELSE 1 END DESC LIMIT 1',TG_TABLE_SCHEMA)
    INTO effective_status USING NEW."roomId",NEW."identityId";
  IF (effective_status IS NOT NULL AND NEW."membershipStatus" IS DISTINCT FROM effective_status)
    OR (effective_status IS NULL AND NEW."membershipStatus" IN ('removed','restricted','banned')) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat membership status must preserve its active restriction layers.';
  END IF;
  rejoining:=TG_OP='UPDATE' AND OLD."membershipStatus"<>'active' AND NEW."membershipStatus"='active';
  IF TG_OP='UPDATE' THEN
    IF NEW."roomId" IS DISTINCT FROM OLD."roomId" OR NEW."identityId" IS DISTINCT FROM OLD."identityId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Immutable chat membership fields cannot be rewritten.';
    END IF;
    -- Only the restriction synchronization trigger advances this private fence.
    -- A direct member UPDATE cannot forge a layer change or reset its revision.
    IF NEW."restrictionRevision" IS DISTINCT FROM OLD."restrictionRevision"
      AND (pg_catalog.pg_trigger_depth()<2 OR NEW."restrictionRevision" IS DISTINCT FROM OLD."restrictionRevision"+1) THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat restriction revision is database managed.';
    END IF;
    IF OLD."identityId"=room_owner AND NEW."membershipStatus"<>'active' THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A tutor owner cannot leave their room without an ownership lifecycle operation.';
    END IF;
    IF OLD."membershipStatus" IN ('removed','restricted','banned') AND NEW."membershipStatus"='left' THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Restricted chat membership requires an explicit authorised restoration.';
    END IF;
    IF NOT rejoining AND (NEW."joinedAt" IS DISTINCT FROM OLD."joinedAt" OR NEW."historyStartSequence" IS DISTINCT FROM OLD."historyStartSequence") THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat membership history boundary cannot be rewritten.';
    END IF;
    IF NOT rejoining AND NEW."lastReadSequence"<OLD."lastReadSequence" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat read position cannot move backwards.';
    END IF;
    changed:=NEW."membershipStatus" IS DISTINCT FROM OLD."membershipStatus"
      OR NEW."membershipRole" IS DISTINCT FROM OLD."membershipRole"
      OR NEW."restrictionRevision" IS DISTINCT FROM OLD."restrictionRevision";
    NEW."membershipGeneration":=OLD."membershipGeneration"+CASE WHEN changed THEN 1 ELSE 0 END;
    NEW.version:=OLD.version+CASE WHEN changed THEN 1 ELSE 0 END;
  ELSE
    IF NEW."membershipStatus"<>'active' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='New chat memberships start active.'; END IF;
    NEW."createdAt":=pg_catalog.clock_timestamp(); NEW."membershipGeneration":=0; NEW.version:=0; NEW."restrictionRevision":=0;
  END IF;
  IF TG_OP='INSERT' OR rejoining THEN
    IF room_status<>'active' OR (room_expiry IS NOT NULL AND room_expiry<=pg_catalog.clock_timestamp()) THEN
      -- IS NOT TRUE deliberately rejects SQL NULL for ownerless platform rooms.
      IF (TG_OP='INSERT' AND room_owner IS NOT NULL AND NEW."identityId"=room_owner
        AND room_status='draft' AND (room_expiry IS NULL OR room_expiry>pg_catalog.clock_timestamp())) IS NOT TRUE THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat room is not accepting memberships.';
      END IF;
    END IF;
    EXECUTE pg_catalog.format('SELECT count(*) FROM %I.chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=''active''',TG_TABLE_SCHEMA)
      INTO active_members USING NEW."roomId";
    IF active_members>=capacity THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat room capacity has been reached.'; END IF;
    NEW."joinedAt":=pg_catalog.clock_timestamp(); NEW."historyStartSequence":=room_next; NEW."lastReadSequence":=room_next-1; NEW."lastReadAt":=NULL;
    IF rejoining THEN NEW."membershipRole":='member'; END IF;
  ELSIF NEW."lastReadSequence"<>OLD."lastReadSequence" THEN
    IF NEW."membershipStatus"<>'active' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Inactive chat membership cannot advance read state.'; END IF;
    NEW."lastReadAt":=pg_catalog.clock_timestamp();
  ELSE NEW."lastReadAt":=OLD."lastReadAt";
  END IF;
  IF NEW."lastReadSequence">=room_next THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat read position exceeds the room sequence.'; END IF;
  IF NEW."lastReadSequence">=NEW."historyStartSequence" THEN
    EXECUTE pg_catalog.format('SELECT EXISTS(SELECT 1 FROM %I.chat_room_message WHERE "roomId"=$1 AND "messageSequence"=$2)',TG_TABLE_SCHEMA)
      INTO existing_read USING NEW."roomId",NEW."lastReadSequence";
    IF NOT existing_read THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat read position requires a visible existing message.'; END IF;
  END IF;
  NEW."leftAt":=CASE WHEN NEW."membershipStatus"='active' THEN NULL WHEN TG_OP='UPDATE' AND OLD."membershipStatus"<>'active' THEN OLD."leftAt" ELSE pg_catalog.clock_timestamp() END;
  NEW."updatedAt":=pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION chat_room_guard_restriction() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE room_owner uuid; room_exists boolean;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat restriction provenance cannot be hard deleted.'; END IF;
  EXECUTE pg_catalog.format('SELECT "ownerIdentityId",true FROM %I.chat_room WHERE id=$1 FOR UPDATE',TG_TABLE_SCHEMA)
    INTO room_owner,room_exists USING NEW."roomId";
  IF room_exists IS NOT TRUE THEN RAISE EXCEPTION USING ERRCODE='23503',MESSAGE='Chat restriction requires its room.'; END IF;
  IF room_owner IS NOT NULL AND NEW."identityId"=room_owner THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A tutor owner requires their active membership.';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.active IS NOT TRUE THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='New chat restriction layers start active.'; END IF;
    NEW."createdAt":=pg_catalog.clock_timestamp(); NEW.version:=0;
  ELSE
    IF NEW."roomId" IS DISTINCT FROM OLD."roomId" OR NEW."identityId" IS DISTINCT FROM OLD."identityId"
      OR NEW.authority IS DISTINCT FROM OLD.authority OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat restriction identity and authority are immutable.';
    END IF;
    IF OLD.active IS NOT TRUE AND NEW.active IS NOT TRUE THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Cleared chat restriction history cannot be rewritten.';
    END IF;
    NEW.version:=OLD.version+1;
  END IF;
  IF NEW.active THEN
    IF NEW.source<>'canonical' OR NEW."imposedByIdentityId" IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='New chat restrictions require canonical protected actor provenance.';
    END IF;
    NEW."imposedAt":=pg_catalog.clock_timestamp(); NEW."clearedByIdentityId":=NULL; NEW."clearedAt":=NULL;
  ELSE
    IF NEW."restrictionStatus" IS DISTINCT FROM OLD."restrictionStatus"
      OR NEW."imposedByIdentityId" IS DISTINCT FROM OLD."imposedByIdentityId"
      OR NEW."imposedAt" IS DISTINCT FROM OLD."imposedAt" OR NEW.source IS DISTINCT FROM OLD.source
      OR NEW."clearedByIdentityId" IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Clearing a chat restriction preserves its provenance and records its actor.';
    END IF;
    NEW."clearedAt":=pg_catalog.clock_timestamp();
  END IF;
  NEW."updatedAt":=pg_catalog.clock_timestamp(); RETURN NEW;
END;
$$;
CREATE FUNCTION chat_room_sync_restriction() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE effective_status text;
BEGIN
  EXECUTE pg_catalog.format('SELECT "restrictionStatus" FROM %I.chat_room_restriction WHERE "roomId"=$1 AND "identityId"=$2 AND active ORDER BY CASE "restrictionStatus" WHEN ''banned'' THEN 3 WHEN ''restricted'' THEN 2 ELSE 1 END DESC LIMIT 1',TG_TABLE_SCHEMA)
    INTO effective_status USING NEW."roomId",NEW."identityId";
  -- The last explicit clear restores a fresh ordinary membership only when the
  -- normal room lifecycle/capacity guards permit it. The server checks current
  -- account/owner eligibility under the same canonical transaction first.
  EXECUTE pg_catalog.format('UPDATE %I.chat_room_member SET "membershipStatus"=$3,"restrictionRevision"="restrictionRevision"+1 WHERE "roomId"=$1 AND "identityId"=$2',TG_TABLE_SCHEMA)
    USING NEW."roomId",NEW."identityId",COALESCE(effective_status,'active');
  RETURN NULL;
END;
$$;
CREATE TRIGGER chat_room_restriction_sync AFTER INSERT OR UPDATE ON chat_room_restriction
  FOR EACH ROW EXECUTE FUNCTION chat_room_sync_restriction();

-- Repair only the confirmed invalid platform-draft active rows. Messages, read
-- positions, joined/history boundaries and previous audits remain intact. This
-- honest machine audit does not attribute the repair to the room's creator.
INSERT INTO chat_room_restriction ("roomId","identityId",authority,"restrictionStatus",source)
  SELECT member."roomId",member."identityId",'platform_admin','restricted','draft_integrity'
  FROM chat_room_member member JOIN chat_room room ON room.id=member."roomId"
  WHERE room."ownershipType"='platform' AND room.status='draft' AND member."membershipStatus"='active';
INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType","targetIdentityId",metadata)
  SELECT "roomId",NULL,'membership_integrity_corrected',"identityId",
    '{"previousStatus":"active","status":"restricted","authority":"platform_admin","restrictionStatus":"restricted","source":"draft_integrity"}'::jsonb
  FROM chat_room_restriction WHERE source='draft_integrity';

CREATE TRIGGER chat_room_restriction_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_restriction
  FOR EACH ROW EXECUTE FUNCTION chat_room_guard_restriction();

-- Retain invoker privileges, qualified application relations and no worker or
-- PUBLIC access. Existing historical migration 017 is deliberately unchanged.
REVOKE ALL ON chat_room_restriction FROM PUBLIC;
REVOKE ALL ON FUNCTION chat_room_audit_metadata_valid(jsonb),chat_room_guard_member(),chat_room_guard_restriction(),chat_room_sync_restriction() FROM PUBLIC;
