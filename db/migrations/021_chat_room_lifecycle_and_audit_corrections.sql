-- A platform suspension requires a deliberate restoration before ordinary
-- archival. Keep the existing invoker-privilege guard and all other invariants.
CREATE OR REPLACE FUNCTION chat_room_guard_room() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE changed boolean; active_members bigint;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat room history cannot be hard deleted.'; END IF;
  IF TG_OP='INSERT' THEN
    NEW."createdAt":=pg_catalog.clock_timestamp(); NEW."updatedAt":=NEW."createdAt"; NEW.version:=0;
    IF NEW."nextMessageSequence"<>1 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A new chat room starts at its first sequence.'; END IF;
    IF NEW."maxMembers" IS NULL THEN NEW."maxMembers":=CASE WHEN NEW."ownershipType"='tutor' THEN 30 ELSE 500 END; END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW."ownershipType" IS DISTINCT FROM OLD."ownershipType"
      OR NEW."ownerIdentityId" IS DISTINCT FROM OLD."ownerIdentityId" OR NEW."createdByIdentityId" IS DISTINCT FROM OLD."createdByIdentityId"
      OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" OR NEW."nextMessageSequence"<OLD."nextMessageSequence" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Immutable chat room fields cannot be rewritten.';
    END IF;
    IF ROW(NEW.name,NEW.description,NEW.subject,NEW."educationLevel",NEW.visibility,NEW.audience,NEW.status,NEW."postingMode",NEW."maxMembers",NEW.rules,NEW."expiresAt")
      IS NOT DISTINCT FROM ROW(OLD.name,OLD.description,OLD.subject,OLD."educationLevel",OLD.visibility,OLD.audience,OLD.status,OLD."postingMode",OLD."maxMembers",OLD.rules,OLD."expiresAt") THEN
      NEW.version:=OLD.version; NEW."updatedAt":=OLD."updatedAt"; NEW."archivedAt":=OLD."archivedAt";
      RETURN NEW;
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
      (OLD.status='draft' AND NEW.status IN ('active','archived','suspended')) OR
      (OLD.status='active' AND NEW.status IN ('locked','archived','suspended')) OR
      (OLD.status='locked' AND NEW.status IN ('active','archived','suspended')) OR
      (OLD.status='archived' AND NEW.status IN ('active','suspended')) OR
      (OLD.status='suspended' AND NEW.status IN ('draft','active','locked'))
    ) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Invalid chat room lifecycle transition.'; END IF;
    IF NEW."maxMembers"<OLD."maxMembers" THEN
      EXECUTE pg_catalog.format('SELECT count(*) FROM %I.chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=''active''',TG_TABLE_SCHEMA)
        INTO active_members USING NEW.id;
      IF active_members>NEW."maxMembers" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat room capacity cannot exclude existing active memberships.'; END IF;
    END IF;
  END IF;
  EXECUTE pg_catalog.format('SELECT %1$I.messaging_trim($1),NULLIF(%1$I.messaging_trim($2),''''),NULLIF(%1$I.messaging_trim($3),''''),NULLIF(%1$I.messaging_trim($4),''''),NULLIF(%1$I.messaging_trim($5),'''')',TG_TABLE_SCHEMA)
    INTO NEW.name,NEW.description,NEW.subject,NEW."educationLevel",NEW.rules USING NEW.name,NEW.description,NEW.subject,NEW."educationLevel",NEW.rules;
  IF TG_OP='UPDATE' THEN
    changed:=ROW(NEW.name,NEW.description,NEW.subject,NEW."educationLevel",NEW.visibility,NEW.audience,NEW.status,NEW."postingMode",NEW."maxMembers",NEW.rules,NEW."expiresAt")
      IS DISTINCT FROM ROW(OLD.name,OLD.description,OLD.subject,OLD."educationLevel",OLD.visibility,OLD.audience,OLD.status,OLD."postingMode",OLD."maxMembers",OLD.rules,OLD."expiresAt");
    NEW.version:=OLD.version+CASE WHEN changed THEN 1 ELSE 0 END;
    NEW."updatedAt":=CASE WHEN changed THEN pg_catalog.clock_timestamp() ELSE OLD."updatedAt" END;
  END IF;
  IF NEW.status='archived' THEN
    NEW."archivedAt":=CASE WHEN TG_OP='UPDATE' AND OLD.status='archived' THEN OLD."archivedAt" ELSE pg_catalog.clock_timestamp() END;
  ELSE NEW."archivedAt":=NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- Existing events are immutable and are not rewritten or revalidated. Legacy
-- empty creation metadata remains readable/insertable; new nonempty creation
-- metadata has exactly one allowlisted initial status. The existing generic
-- metadata constraint continues to validate every other audit event.
CREATE OR REPLACE FUNCTION chat_room_guard_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat room audit events are append only.'; END IF;
  IF NEW."eventType"='room_created' AND NEW.metadata NOT IN (
    '{}'::jsonb,'{"status":"draft"}'::jsonb,'{"status":"active"}'::jsonb
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat room creation audit metadata requires a validated initial status.';
  END IF;
  NEW."createdAt":=pg_catalog.clock_timestamp(); RETURN NEW;
END;
$$;
