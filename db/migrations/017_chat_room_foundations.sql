-- Separate chat-room foundations. Existing accounts, profiles, conversations,
-- messages, preferences and notification processing are not changed or seeded.
-- Current account/owner eligibility is checked by the canonical server domain
-- under transaction locks, not by cross-table CHECK constraints or cached rooms.
CREATE FUNCTION chat_room_plain_text(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
  SELECT value COLLATE "C" !~ '<[/]?[A-Za-z][^>]*>'
$$;
CREATE TABLE chat_room (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "ownershipType" text NOT NULL CHECK ("ownershipType" IN ('platform','tutor')),
  "ownerIdentityId" uuid REFERENCES messaging_identity(id),
  "createdByIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  name text NOT NULL CHECK (pg_catalog.char_length(name) BETWEEN 3 AND 100 AND name=messaging_trim(name) AND chat_room_plain_text(name)),
  description text CHECK (pg_catalog.char_length(description)<=2000 AND chat_room_plain_text(description)),
  subject text CHECK (pg_catalog.char_length(subject)<=100 AND chat_room_plain_text(subject)),
  "educationLevel" text CHECK (pg_catalog.char_length("educationLevel")<=100 AND chat_room_plain_text("educationLevel")),
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('public','approval_required','private')),
  audience text NOT NULL DEFAULT 'adults' CHECK (audience IN ('adults','verified_tutors','adult_students','adult_guardians','supervised')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','locked','archived','suspended')),
  "postingMode" text NOT NULL DEFAULT 'all_members' CHECK ("postingMode" IN ('all_members','moderators_only','owner_only')),
  "maxMembers" integer NOT NULL CHECK ("maxMembers" BETWEEN 1 AND 10000),
  rules text CHECK (pg_catalog.char_length(rules)<=5000 AND chat_room_plain_text(rules)),
  "nextMessageSequence" bigint NOT NULL DEFAULT 1 CHECK ("nextMessageSequence">=1),
  version bigint NOT NULL DEFAULT 0 CHECK (version>=0),
  "createdAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  "archivedAt" timestamptz,
  "expiresAt" timestamptz,
  CHECK (("ownershipType"='platform')=("ownerIdentityId" IS NULL)),
  CHECK ("ownershipType"<>'platform' OR "postingMode"<>'owner_only'),
  CHECK ("ownershipType"<>'tutor' OR "maxMembers"<=100),
  CHECK ((status='archived')=("archivedAt" IS NOT NULL)),
  CHECK ("expiresAt" IS NULL OR "expiresAt">"createdAt")
);
CREATE INDEX chat_room_discovery_idx ON chat_room (audience,id)
  WHERE status IN ('active','locked') AND visibility IN ('public','approval_required');
CREATE INDEX chat_room_owner_idx ON chat_room ("ownerIdentityId",id)
  WHERE "ownershipType"='tutor';

-- Ownership has one source of truth: chat_room.ownerIdentityId. The owner is an
-- active participant and consumes one capacity slot; there is no owner role.
-- One durable membership row survives leave/rejoin and retains message FKs.
CREATE TABLE chat_room_member (
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "identityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "membershipRole" text NOT NULL DEFAULT 'member' CHECK ("membershipRole" IN ('member','moderator')),
  "membershipStatus" text NOT NULL DEFAULT 'active' CHECK ("membershipStatus" IN ('active','left','removed','restricted','banned')),
  "joinedAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  "leftAt" timestamptz,
  "membershipGeneration" bigint NOT NULL DEFAULT 0 CHECK ("membershipGeneration">=0),
  version bigint NOT NULL DEFAULT 0 CHECK (version>=0),
  "historyStartSequence" bigint NOT NULL DEFAULT 1 CHECK ("historyStartSequence">=1),
  "lastReadSequence" bigint NOT NULL DEFAULT 0 CHECK ("lastReadSequence">=0),
  "lastReadAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY ("roomId","identityId"),
  CHECK (("membershipStatus"='active')=("leftAt" IS NULL)),
  CHECK ("lastReadSequence">="historyStartSequence"-1)
);
CREATE INDEX chat_room_member_identity_idx ON chat_room_member ("identityId","roomId") INCLUDE ("membershipStatus");
CREATE INDEX chat_room_member_active_idx ON chat_room_member ("roomId","identityId")
  INCLUDE ("membershipRole","membershipGeneration","historyStartSequence") WHERE "membershipStatus"='active';

CREATE TABLE chat_room_message (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "senderIdentityId" uuid NOT NULL,
  "senderMembershipGeneration" bigint NOT NULL CHECK ("senderMembershipGeneration">=0),
  "messageSequence" bigint NOT NULL CHECK ("messageSequence">=1),
  body text NOT NULL CHECK (pg_catalog.char_length(body) BETWEEN 1 AND 10000 AND messaging_trim(body)<>''),
  "clientMessageId" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  FOREIGN KEY ("roomId","senderIdentityId") REFERENCES chat_room_member("roomId","identityId"),
  UNIQUE ("roomId","messageSequence")
);
CREATE UNIQUE INDEX chat_room_message_sender_client_idx ON chat_room_message ("senderIdentityId","clientMessageId")
  WHERE "clientMessageId" IS NOT NULL;

CREATE FUNCTION chat_room_audit_metadata_valid(value jsonb) RETURNS boolean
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
    ELSE RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;
CREATE TABLE chat_room_audit_event (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "roomId" uuid NOT NULL REFERENCES chat_room(id),
  "actorIdentityId" uuid NOT NULL REFERENCES messaging_identity(id),
  "eventType" text NOT NULL CHECK ("eventType" IN ('room_created','room_updated','room_status_changed','member_added','member_status_changed','member_role_changed')),
  "targetIdentityId" uuid REFERENCES messaging_identity(id),
  metadata jsonb NOT NULL DEFAULT '{}' CHECK (chat_room_audit_metadata_valid(metadata)),
  "createdAt" timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
CREATE INDEX chat_room_audit_history_idx ON chat_room_audit_event ("roomId","createdAt" DESC,id DESC);

CREATE FUNCTION chat_room_guard_room() RETURNS trigger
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
    -- Message allocation changes only the counter. Preserve configuration CAS
    -- and timestamps without re-trimming five unchanged text fields per send.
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
      (OLD.status='suspended' AND NEW.status IN ('draft','active','locked','archived'))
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
CREATE TRIGGER chat_room_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room FOR EACH ROW EXECUTE FUNCTION chat_room_guard_room();

CREATE FUNCTION chat_room_guard_member() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE room_next bigint; room_owner uuid; room_status text; room_expiry timestamptz; capacity integer; active_members bigint; existing_read boolean; rejoining boolean; changed boolean;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat membership history cannot be hard deleted.'; END IF;
  EXECUTE pg_catalog.format('SELECT "nextMessageSequence","ownerIdentityId",status,"expiresAt","maxMembers" FROM %I.chat_room WHERE id=$1 FOR UPDATE',TG_TABLE_SCHEMA)
    INTO room_next,room_owner,room_status,room_expiry,capacity USING NEW."roomId";
  IF room_next IS NULL THEN RAISE EXCEPTION USING ERRCODE='23503',MESSAGE='Chat room membership requires its room.'; END IF;
  rejoining:=TG_OP='UPDATE' AND OLD."membershipStatus"<>'active' AND NEW."membershipStatus"='active';
  IF TG_OP='UPDATE' THEN
    IF NEW."roomId" IS DISTINCT FROM OLD."roomId" OR NEW."identityId" IS DISTINCT FROM OLD."identityId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Immutable chat membership fields cannot be rewritten.';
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
    changed:=NEW."membershipStatus" IS DISTINCT FROM OLD."membershipStatus" OR NEW."membershipRole" IS DISTINCT FROM OLD."membershipRole";
    NEW."membershipGeneration":=OLD."membershipGeneration"+CASE WHEN changed THEN 1 ELSE 0 END;
    NEW.version:=OLD.version+CASE WHEN changed THEN 1 ELSE 0 END;
  ELSE
    IF NEW."membershipStatus"<>'active' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='New chat memberships start active.'; END IF;
    NEW."createdAt":=pg_catalog.clock_timestamp(); NEW."membershipGeneration":=0; NEW.version:=0;
  END IF;
  IF TG_OP='INSERT' OR rejoining THEN
    IF room_status<>'active' OR (room_expiry IS NOT NULL AND room_expiry<=pg_catalog.clock_timestamp()) THEN
      -- The tutor owner's compulsory initial membership can be established
      -- while a room is still an unpublished draft, but no ordinary member can.
      IF NOT (TG_OP='INSERT' AND NEW."identityId"=room_owner AND room_status='draft' AND (room_expiry IS NULL OR room_expiry>pg_catalog.clock_timestamp())) THEN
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
CREATE TRIGGER chat_room_member_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_member FOR EACH ROW EXECUTE FUNCTION chat_room_guard_member();

CREATE FUNCTION chat_room_check_owner_membership() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE room_id uuid; owner_id uuid; owner_present boolean;
BEGIN
  IF TG_TABLE_NAME='chat_room' THEN room_id:=NEW.id; ELSE room_id:=NEW."roomId"; END IF;
  EXECUTE pg_catalog.format('SELECT "ownerIdentityId" FROM %I.chat_room WHERE id=$1 FOR UPDATE',TG_TABLE_SCHEMA) INTO owner_id USING room_id;
  IF owner_id IS NULL THEN RETURN NULL; END IF;
  EXECUTE pg_catalog.format('SELECT EXISTS(SELECT 1 FROM %I.chat_room_member WHERE "roomId"=$1 AND "identityId"=$2 AND "membershipStatus"=''active'')',TG_TABLE_SCHEMA)
    INTO owner_present USING room_id,owner_id;
  IF NOT owner_present THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='A tutor room requires its active owner membership.'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER chat_room_owner_membership AFTER INSERT ON chat_room DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chat_room_check_owner_membership();
-- Once initial owner membership is established, the immediate membership guard
-- prohibits its deletion, identity rewrite or inactive status. Rechecking that
-- same invariant on every ordinary member read update would be redundant work.

CREATE FUNCTION chat_room_guard_message() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE room_status text; room_expiry timestamptz; room_owner uuid; posting_mode text; member_status text; member_role text; member_generation bigint; allocated bigint;
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat messages preserve immutable original history.'; END IF;
  IF NEW."messageSequence" IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat message sequence is database allocated.'; END IF;
  EXECUTE pg_catalog.format('SELECT status,"expiresAt","ownerIdentityId","postingMode" FROM %I.chat_room WHERE id=$1 FOR UPDATE',TG_TABLE_SCHEMA)
    INTO room_status,room_expiry,room_owner,posting_mode USING NEW."roomId";
  IF room_status IS DISTINCT FROM 'active' OR (room_expiry IS NOT NULL AND room_expiry<=pg_catalog.clock_timestamp()) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat room is not accepting messages.';
  END IF;
  EXECUTE pg_catalog.format('SELECT "membershipStatus","membershipRole","membershipGeneration" FROM %I.chat_room_member WHERE "roomId"=$1 AND "identityId"=$2 FOR SHARE',TG_TABLE_SCHEMA)
    INTO member_status,member_role,member_generation USING NEW."roomId",NEW."senderIdentityId";
  IF member_status IS DISTINCT FROM 'active' OR member_generation IS DISTINCT FROM NEW."senderMembershipGeneration" THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat message requires a current active membership generation.';
  END IF;
  IF (posting_mode='owner_only' AND NEW."senderIdentityId" IS DISTINCT FROM room_owner)
    OR (posting_mode='moderators_only' AND NEW."senderIdentityId" IS DISTINCT FROM room_owner AND member_role<>'moderator') THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat posting mode does not allow this sender.';
  END IF;
  EXECUTE pg_catalog.format('UPDATE %I.chat_room SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=$1 RETURNING "nextMessageSequence"-1',TG_TABLE_SCHEMA)
    INTO allocated USING NEW."roomId";
  NEW."messageSequence":=allocated; NEW."createdAt":=pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER chat_room_message_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_message FOR EACH ROW EXECUTE FUNCTION chat_room_guard_message();

CREATE FUNCTION chat_room_guard_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Chat room audit events are append only.'; END IF;
  NEW."createdAt":=pg_catalog.clock_timestamp(); RETURN NEW;
END;
$$;
CREATE TRIGGER chat_room_audit_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION chat_room_guard_audit();

-- Functions retain invoker privileges and qualify all application relations
-- through the trigger's trusted schema. No realtime/worker grant is added.
REVOKE ALL ON chat_room,chat_room_member,chat_room_message,chat_room_audit_event FROM PUBLIC;
REVOKE ALL ON FUNCTION chat_room_plain_text(text),chat_room_audit_metadata_valid(jsonb),chat_room_guard_room(),chat_room_guard_member(),chat_room_check_owner_membership(),chat_room_guard_message(),chat_room_guard_audit() FROM PUBLIC;
