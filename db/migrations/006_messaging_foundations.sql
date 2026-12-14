-- Additive messaging foundations. No existing user, session, role or ticket is
-- changed, and no member is granted messaging eligibility by this migration.
-- Protected UUID identities retain authorship without retaining the deleted
-- account link, names, email addresses or authentication credentials.
CREATE TABLE messaging_identity (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "userId" text UNIQUE REFERENCES "user" (id) ON DELETE SET NULL,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE messaging_profile (
  "userId" text PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE,
  "ageCategory" text NOT NULL DEFAULT 'unknown' CHECK ("ageCategory" IN ('unknown', 'under_18', 'adult')),
  "tutorVerificationStatus" text NOT NULL DEFAULT 'unverified' CHECK ("tutorVerificationStatus" IN ('unverified', 'pending', 'verified', 'rejected', 'suspended')),
  "messagingStatus" text NOT NULL DEFAULT 'pending' CHECK ("messagingStatus" IN ('pending', 'enabled', 'restricted', 'suspended')),
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE guardian_student (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "guardianIdentityId" uuid NOT NULL REFERENCES messaging_identity (id),
  "studentIdentityId" uuid NOT NULL REFERENCES messaging_identity (id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'revoked', 'rejected')),
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "verifiedAt" timestamptz,
  "revokedAt" timestamptz,
  CHECK ("guardianIdentityId" <> "studentIdentityId"),
  CHECK (status <> 'verified' OR "verifiedAt" IS NOT NULL),
  CHECK (status NOT IN ('pending', 'rejected') OR "verifiedAt" IS NULL),
  CHECK ((status = 'revoked') = ("revokedAt" IS NOT NULL)),
  CHECK ("verifiedAt" IS NULL OR "verifiedAt" >= "createdAt"),
  CHECK ("revokedAt" IS NULL OR "revokedAt" >= "createdAt"),
  CHECK ("verifiedAt" IS NULL OR "revokedAt" IS NULL OR "revokedAt" >= "verifiedAt")
);

CREATE UNIQUE INDEX guardian_student_active_pair_idx
  ON guardian_student ("guardianIdentityId", "studentIdentityId")
  WHERE status IN ('pending', 'verified');
CREATE INDEX guardian_student_student_status_idx
  ON guardian_student ("studentIdentityId", status, "guardianIdentityId");

-- SQL and TypeScript both treat these fields as plain text, never trusted HTML.
-- This helper matches surrounding Unicode whitespace without changing internal
-- spacing or line breaks. Text length is counted in PostgreSQL characters.
CREATE FUNCTION messaging_trim(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog
AS $$
  SELECT pg_catalog.regexp_replace(value,
    U&'^[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+|[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+$',
    '', 'g')
$$;

CREATE TABLE conversation (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  subject text NOT NULL CHECK (pg_catalog.char_length(subject) BETWEEN 1 AND 150),
  "conversationType" text NOT NULL CHECK ("conversationType" IN ('direct', 'supervised')),
  "createdByIdentityId" uuid NOT NULL REFERENCES messaging_identity (id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed', 'restricted')),
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastMessageAt" timestamptz,
  "nextMessageSequence" bigint NOT NULL DEFAULT 1 CHECK ("nextMessageSequence" >= 1)
);
CREATE INDEX conversation_latest_idx ON conversation ("lastMessageAt" DESC, id DESC);

CREATE TABLE conversation_participant (
  "conversationId" uuid NOT NULL REFERENCES conversation (id),
  "identityId" uuid NOT NULL REFERENCES messaging_identity (id),
  "participantType" text NOT NULL DEFAULT 'member' CHECK ("participantType" IN ('member', 'supervising_guardian')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed', 'restricted')),
  "joinedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastReadSequence" bigint NOT NULL DEFAULT 0 CHECK ("lastReadSequence" >= 0),
  "lastReadAt" timestamptz,
  "archivedAt" timestamptz,
  "leftAt" timestamptz,
  PRIMARY KEY ("conversationId", "identityId"),
  CHECK ((status = 'removed') = ("leftAt" IS NOT NULL))
);
CREATE INDEX conversation_participant_identity_status_idx
  ON conversation_participant ("identityId", status, "conversationId")
  INCLUDE ("lastReadSequence", "archivedAt");

CREATE TABLE message (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  "conversationId" uuid NOT NULL REFERENCES conversation (id),
  "senderIdentityId" uuid NOT NULL,
  sequence bigint NOT NULL CHECK (sequence >= 1),
  body text NOT NULL CHECK (pg_catalog.char_length(body) BETWEEN 1 AND 10000 AND messaging_trim(body) <> ''),
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "clientMessageId" uuid,
  FOREIGN KEY ("conversationId", "senderIdentityId")
    REFERENCES conversation_participant ("conversationId", "identityId"),
  CONSTRAINT message_conversation_sequence_key UNIQUE ("conversationId", sequence)
    INCLUDE ("senderIdentityId")
);
CREATE UNIQUE INDEX message_sender_client_key_idx
  ON message ("senderIdentityId", "clientMessageId")
  WHERE "clientMessageId" IS NOT NULL;

CREATE TABLE user_block (
  "blockerIdentityId" uuid NOT NULL REFERENCES messaging_identity (id),
  "blockedIdentityId" uuid NOT NULL REFERENCES messaging_identity (id),
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("blockerIdentityId", "blockedIdentityId"),
  CHECK ("blockerIdentityId" <> "blockedIdentityId")
);
CREATE INDEX user_block_reverse_idx ON user_block ("blockedIdentityId", "blockerIdentityId");

-- Trigger code uses its table's trusted schema rather than the caller's search
-- path. Functions retain invoker privileges; no SECURITY DEFINER is required.
CREATE FUNCTION messaging_guard_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  account_exists boolean;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Messaging identity cannot be rewritten.';
  END IF;
  IF NEW."userId" IS DISTINCT FROM OLD."userId" THEN
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %I."user" WHERE id = $1)', TG_TABLE_SCHEMA)
      INTO account_exists USING OLD."userId";
    -- The only initial transition is the FK's unlink after account deletion.
    -- Detached historical identities must never be reassigned to another user.
    IF NEW."userId" IS NOT NULL OR account_exists THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Messaging identity account link cannot be reassigned.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_identity_guard BEFORE UPDATE ON messaging_identity
  FOR EACH ROW EXECUTE FUNCTION messaging_guard_identity();

CREATE FUNCTION messaging_guard_conversation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND
      (NEW.id IS DISTINCT FROM OLD.id
       OR NEW."conversationType" IS DISTINCT FROM OLD."conversationType"
       OR NEW."createdByIdentityId" IS DISTINCT FROM OLD."createdByIdentityId"
       OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
       OR NEW."nextMessageSequence" < OLD."nextMessageSequence") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Immutable conversation fields cannot be changed.';
  END IF;
  EXECUTE pg_catalog.format('SELECT %I.messaging_trim($1)', TG_TABLE_SCHEMA)
    INTO NEW.subject USING NEW.subject;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_conversation_guard BEFORE INSERT OR UPDATE ON conversation
  FOR EACH ROW EXECUTE FUNCTION messaging_guard_conversation();

CREATE FUNCTION messaging_guard_relationship() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  guardian_role text;
  student_role text;
BEGIN
  IF TG_OP = 'UPDATE' AND
      (NEW.id IS DISTINCT FROM OLD.id
       OR NEW."guardianIdentityId" IS DISTINCT FROM OLD."guardianIdentityId"
       OR NEW."studentIdentityId" IS DISTINCT FROM OLD."studentIdentityId"
       OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
       OR (OLD.status IN ('revoked', 'rejected') AND NEW.status IS DISTINCT FROM OLD.status)
       OR (OLD."verifiedAt" IS NOT NULL AND NEW."verifiedAt" IS DISTINCT FROM OLD."verifiedAt")
       OR (OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt")) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Guardian relationship history cannot be rewritten.';
  END IF;
  -- Historical records survive account deletion; unchanged revoked/rejected
  -- history need not assert that both accounts still exist.
  IF TG_OP = 'INSERT' OR NEW.status IN ('pending', 'verified') THEN
    EXECUTE pg_catalog.format(
      'SELECT g.role, s.role FROM %1$I.messaging_identity gi
       JOIN %1$I."user" g ON g.id = gi."userId"
       CROSS JOIN %1$I.messaging_identity si
       JOIN %1$I."user" s ON s.id = si."userId"
       WHERE gi.id = $1 AND si.id = $2', TG_TABLE_SCHEMA)
      INTO guardian_role, student_role USING NEW."guardianIdentityId", NEW."studentIdentityId";
    IF guardian_role IS DISTINCT FROM 'parent_guardian' OR student_role IS DISTINCT FROM 'student' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Guardian relationship accounts are not eligible.';
    END IF;
  END IF;
  IF NEW.status = 'verified' AND NEW."verifiedAt" IS NULL THEN NEW."verifiedAt" := pg_catalog.clock_timestamp(); END IF;
  IF NEW.status = 'revoked' AND NEW."revokedAt" IS NULL THEN NEW."revokedAt" := pg_catalog.clock_timestamp(); END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_relationship_guard BEFORE INSERT OR UPDATE ON guardian_student
  FOR EACH ROW EXECUTE FUNCTION messaging_guard_relationship();

CREATE FUNCTION messaging_guard_participant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  existing_sequence boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Messaging participants preserve historical authorship.';
  END IF;
  IF TG_OP = 'UPDATE' AND
      (NEW."conversationId" IS DISTINCT FROM OLD."conversationId"
       OR NEW."identityId" IS DISTINCT FROM OLD."identityId"
       OR NEW."participantType" IS DISTINCT FROM OLD."participantType"
       OR NEW."joinedAt" IS DISTINCT FROM OLD."joinedAt") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Immutable participant fields cannot be changed.';
  END IF;
  EXECUTE pg_catalog.format('SELECT 1 FROM %I.conversation WHERE id = $1 FOR UPDATE', TG_TABLE_SCHEMA)
    USING NEW."conversationId";
  IF TG_OP = 'UPDATE' AND NEW."lastReadSequence" < OLD."lastReadSequence" THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Read position cannot move backwards.';
  END IF;
  IF NEW."lastReadSequence" > 0 THEN
    EXECUTE pg_catalog.format(
      'SELECT EXISTS (SELECT 1 FROM %I.message WHERE "conversationId" = $1 AND sequence = $2)', TG_TABLE_SCHEMA)
      INTO existing_sequence USING NEW."conversationId", NEW."lastReadSequence";
    IF NOT existing_sequence THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Read position must identify an existing message.';
    END IF;
  END IF;
  IF NEW.status = 'removed' AND NEW."leftAt" IS NULL THEN NEW."leftAt" := pg_catalog.clock_timestamp(); END IF;
  IF TG_OP = 'UPDATE' AND (NEW."lastReadSequence" > OLD."lastReadSequence" OR NEW."lastReadAt" IS DISTINCT FROM OLD."lastReadAt") THEN
    NEW."lastReadAt" := pg_catalog.clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_participant_guard BEFORE INSERT OR UPDATE OR DELETE ON conversation_participant
  FOR EACH ROW EXECUTE FUNCTION messaging_guard_participant();

CREATE FUNCTION messaging_guard_message() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  allocated bigint;
  latest bigint;
  conversation_status text;
  conversation_type text;
  member_count bigint;
  guardian_count bigint;
  inactive_count bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Messages are immutable.';
  END IF;
  EXECUTE pg_catalog.format(
    'SELECT "nextMessageSequence" - 1, status, "conversationType" FROM %I.conversation WHERE id = $1 FOR UPDATE', TG_TABLE_SCHEMA)
    INTO allocated, conversation_status, conversation_type USING NEW."conversationId";
  IF allocated IS NULL OR NEW.sequence IS DISTINCT FROM allocated OR NEW.sequence < 1 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Message sequence must be allocated in its conversation transaction.';
  END IF;
  EXECUTE pg_catalog.format(
    'SELECT sequence FROM %I.message WHERE "conversationId" = $1 ORDER BY sequence DESC LIMIT 1', TG_TABLE_SCHEMA)
    INTO latest USING NEW."conversationId";
  IF latest IS NOT NULL AND NEW.sequence <= latest THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Message sequence must move forwards.';
  END IF;
  EXECUTE pg_catalog.format(
    'SELECT count(*) FILTER (WHERE "participantType" = ''member''),
            count(*) FILTER (WHERE "participantType" = ''supervising_guardian''),
            count(*) FILTER (WHERE status <> ''active'' OR "leftAt" IS NOT NULL)
       FROM %I.conversation_participant WHERE "conversationId" = $1', TG_TABLE_SCHEMA)
    INTO member_count, guardian_count, inactive_count USING NEW."conversationId";
  IF conversation_status <> 'active' OR inactive_count > 0 OR member_count <> 2
      OR (conversation_type = 'direct' AND guardian_count <> 0)
      OR (conversation_type = 'supervised' AND guardian_count < 1) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Conversation is not arranged for new messages.';
  END IF;
  NEW."createdAt" := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_message_guard BEFORE INSERT OR UPDATE OR DELETE ON message
  FOR EACH ROW EXECUTE FUNCTION messaging_guard_message();

CREATE FUNCTION messaging_update_conversation_metadata() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  EXECUTE pg_catalog.format(
    'UPDATE %I.conversation SET "lastMessageAt" = $1, "updatedAt" = $1 WHERE id = $2', TG_TABLE_SCHEMA)
    USING NEW."createdAt", NEW."conversationId";
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_message_metadata AFTER INSERT ON message
  FOR EACH ROW EXECUTE FUNCTION messaging_update_conversation_metadata();

-- Deferred checks make conversation + participants + initial message atomic.
-- Multiple supervising guardians fit the relational model; the initial server
-- policy permits exactly one and must explicitly authorize future expansion.
CREATE FUNCTION messaging_check_conversation_shape() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  conversation_id uuid;
  conversation_type text;
  creator uuid;
  member_count bigint;
  guardian_count bigint;
  creator_present boolean;
  initial_message boolean;
BEGIN
  IF TG_TABLE_NAME = 'conversation' THEN conversation_id := NEW.id;
  ELSE conversation_id := NEW."conversationId"; END IF;
  EXECUTE pg_catalog.format('SELECT "conversationType", "createdByIdentityId" FROM %I.conversation WHERE id = $1 FOR UPDATE', TG_TABLE_SCHEMA)
    INTO conversation_type, creator USING conversation_id;
  IF conversation_type IS NULL THEN RETURN NULL; END IF;
  EXECUTE pg_catalog.format(
    'SELECT count(*) FILTER (WHERE "participantType" = ''member''),
            count(*) FILTER (WHERE "participantType" = ''supervising_guardian''),
            coalesce(bool_or("identityId" = $2), false)
       FROM %I.conversation_participant WHERE "conversationId" = $1', TG_TABLE_SCHEMA)
    INTO member_count, guardian_count, creator_present USING conversation_id, creator;
  EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %I.message WHERE "conversationId" = $1)', TG_TABLE_SCHEMA)
    INTO initial_message USING conversation_id;
  IF member_count <> 2 OR NOT creator_present OR NOT initial_message
      OR (conversation_type = 'direct' AND guardian_count <> 0)
      OR (conversation_type = 'supervised' AND guardian_count < 1) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Conversation requires its complete participant arrangement and initial message.';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER messaging_conversation_shape
  AFTER INSERT ON conversation DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION messaging_check_conversation_shape();
CREATE CONSTRAINT TRIGGER messaging_participant_shape
  AFTER INSERT ON conversation_participant DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION messaging_check_conversation_shape();
