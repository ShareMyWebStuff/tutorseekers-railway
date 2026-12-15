-- Durable positions belong to application users, never a socket or device.
-- Counters are rows locked by the writer until COMMIT, not database sequences.
CREATE TABLE messaging_sync_state (
  "userId" text PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  "retainedThrough" bigint NOT NULL DEFAULT 0,
  CHECK ("retainedThrough" >= 0 AND "retainedThrough" <= version)
);
CREATE TABLE messaging_sync_change (
  "userId" text NOT NULL REFERENCES messaging_sync_state ("userId") ON DELETE CASCADE,
  version bigint NOT NULL CHECK (version > 0),
  kind text NOT NULL CHECK (kind IN ('conversation','workspace')),
  -- Deliberately no conversation FK: cascading removal could silently create
  -- a hole without moving the retention floor. HTTP rechecks current access.
  "conversationId" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY ("userId",version),
  CHECK ((kind='conversation') = ("conversationId" IS NOT NULL))
);
CREATE INDEX messaging_sync_change_retention_idx
  ON messaging_sync_change ("createdAt","userId",version);

ALTER TABLE messaging_api_rate_limit DROP CONSTRAINT messaging_api_rate_limit_action_check;
ALTER TABLE messaging_api_rate_limit ADD CONSTRAINT messaging_api_rate_limit_action_check
  CHECK (action IN ('browse','recipients','create','send','read','archive','unread','draft-access','sync'));

CREATE FUNCTION messaging_append_sync_change(schema_name text, recipient_user_ids text[], scope_conversation uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE locked_users text[];
BEGIN
  IF schema_name IS NULL OR schema_name='' THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='A recovery schema is required.';
  END IF;
  IF recipient_user_ids IS NULL OR pg_catalog.cardinality(recipient_user_ids)=0 THEN RETURN; END IF;
  -- Insert and lock in the same deterministic order. Unrelated recipients do
  -- not share a counter. Normal transaction deadlock retries remain necessary
  -- for arbitrary multi-statement business DML with previously acquired locks.
  EXECUTE pg_catalog.format(
    'INSERT INTO %1$I.messaging_sync_state ("userId")
     SELECT id FROM %1$I."user" WHERE id=ANY($1) ORDER BY id
     ON CONFLICT ("userId") DO NOTHING', schema_name) USING recipient_user_ids;
  EXECUTE pg_catalog.format(
    'SELECT pg_catalog.array_agg(locked."userId" ORDER BY locked."userId") FROM (
       SELECT "userId" FROM %1$I.messaging_sync_state WHERE "userId"=ANY($1)
       ORDER BY "userId" FOR UPDATE
     ) locked', schema_name) INTO locked_users USING recipient_user_ids;
  IF locked_users IS NULL THEN RETURN; END IF;
  EXECUTE pg_catalog.format(
    'WITH advanced AS (
       UPDATE %1$I.messaging_sync_state head SET version=head.version+1,
         "retainedThrough"=GREATEST(head."retainedThrough",head.version+1-10000)
       WHERE head."userId"=ANY($1)
       RETURNING head."userId",head.version,head."retainedThrough"
     ), recorded AS (
       INSERT INTO %1$I.messaging_sync_change ("userId",version,kind,"conversationId")
       SELECT "userId",version,CASE WHEN $2::uuid IS NULL THEN ''workspace'' ELSE ''conversation'' END,$2
       FROM advanced RETURNING version
     )
     DELETE FROM %1$I.messaging_sync_change old USING advanced
     WHERE old."userId"=advanced."userId" AND old.version<=advanced."retainedThrough"', schema_name)
    USING locked_users,scope_conversation;
END;
$$;

CREATE FUNCTION messaging_cleanup_sync_changes(schema_name text, batch_size integer DEFAULT 500)
RETURNS integer LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  target_user text;
  last_expired bigint;
  deleted_through bigint;
  deleted_count integer;
  removed integer := 0;
BEGIN
  IF schema_name IS NULL OR schema_name='' OR batch_size IS NULL OR batch_size<1 OR batch_size>1000 THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='Invalid recovery cleanup configuration.';
  END IF;
  -- Find a bounded indexed candidate set without locking journal rows first.
  -- Lock at most20 heads, in writer order, skipping busy readers/writers. Only
  -- then delete journal rows. This is the same head-before-journal lock order
  -- used by appends and HTTP snapshot readers.
  FOR target_user IN EXECUTE pg_catalog.format(
    'SELECT head."userId" FROM %1$I.messaging_sync_state head
     JOIN (SELECT DISTINCT candidate."userId" FROM (
       SELECT "userId" FROM %1$I.messaging_sync_change
       WHERE "createdAt"<pg_catalog.statement_timestamp()-interval ''7 days''
       ORDER BY "createdAt","userId",version LIMIT $1
     ) candidate) due ON due."userId"=head."userId"
     ORDER BY head."userId" LIMIT 20 FOR UPDATE OF head SKIP LOCKED', schema_name) USING batch_size
  LOOP
    EXIT WHEN removed>=batch_size;
    EXECUTE pg_catalog.format(
      'SELECT max(version) FROM %I.messaging_sync_change WHERE "userId"=$1
       AND "createdAt"<pg_catalog.statement_timestamp()-interval ''7 days''', schema_name)
      INTO last_expired USING target_user;
    IF last_expired IS NULL THEN CONTINUE; END IF;
    -- Delete a bounded version prefix. Backdated/skewed timestamps can retire
    -- an earlier position conservatively; they cannot create a replay hole.
    EXECUTE pg_catalog.format(
      'WITH prefix AS (
         SELECT version FROM %1$I.messaging_sync_change WHERE "userId"=$1 AND version<=$2
         ORDER BY version LIMIT $3
       ), deleted AS (
         DELETE FROM %1$I.messaging_sync_change journal USING prefix
         WHERE journal."userId"=$1 AND journal.version=prefix.version RETURNING journal.version
       ) SELECT count(*)::integer,max(version) FROM deleted', schema_name)
      INTO deleted_count,deleted_through USING target_user,last_expired,batch_size-removed;
    IF deleted_count>0 THEN
      EXECUTE pg_catalog.format(
        'UPDATE %I.messaging_sync_state SET "retainedThrough"=GREATEST("retainedThrough",$2)
         WHERE "userId"=$1', schema_name) USING target_user,deleted_through;
      removed := removed+deleted_count;
    END IF;
  END LOOP;
  RETURN removed;
END;
$$;

-- Record invalidations, not authorization decisions or private state. The
-- recovery API applies the existing canonical current read policy before it
-- discloses a scoped identifier. Permission changes remain generic here.
CREATE FUNCTION messaging_record_sync_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  changed_user text;
  excluded_user text;
  changed_identities uuid[];
  changed_conversation uuid;
  scope_conversation uuid;
  affected_sql text;
  target_users text[];
BEGIN
  IF TG_TABLE_NAME='message' THEN
    changed_conversation := NEW."conversationId";
    scope_conversation := changed_conversation;
  ELSIF TG_TABLE_NAME='conversation_participant' THEN
    IF TG_OP='DELETE' THEN
      changed_conversation := OLD."conversationId"; changed_identities := ARRAY[OLD."identityId"];
    ELSE
      changed_conversation := NEW."conversationId"; changed_identities := ARRAY[NEW."identityId"];
      IF TG_OP='UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status AND OLD."leftAt" IS NOT DISTINCT FROM NEW."leftAt" THEN
        IF OLD."lastReadSequence" IS NOT DISTINCT FROM NEW."lastReadSequence"
           AND (OLD."archivedAt" IS NULL) IS NOT DISTINCT FROM (NEW."archivedAt" IS NULL) THEN RETURN NEW; END IF;
        EXECUTE pg_catalog.format('SELECT "userId" FROM %I.messaging_identity WHERE id=$1',TG_TABLE_SCHEMA)
          INTO changed_user USING NEW."identityId";
        target_users := ARRAY[changed_user];
        scope_conversation := changed_conversation;
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='conversation' THEN
    IF OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
    changed_conversation := NEW.id;
  ELSIF TG_TABLE_NAME='messaging_profile' THEN
    IF TG_OP='UPDATE' AND OLD."ageCategory" IS NOT DISTINCT FROM NEW."ageCategory"
       AND OLD."tutorVerificationStatus" IS NOT DISTINCT FROM NEW."tutorVerificationStatus"
       AND OLD."messagingStatus" IS NOT DISTINCT FROM NEW."messagingStatus" THEN RETURN NEW; END IF;
    IF TG_OP='DELETE' THEN changed_user := OLD."userId"; ELSE changed_user := NEW."userId"; END IF;
  ELSIF TG_TABLE_NAME='user' THEN
    IF TG_OP='DELETE' THEN changed_user := OLD.id; excluded_user := OLD.id;
    ELSE
      IF OLD.role IS NOT DISTINCT FROM NEW.role AND OLD.banned IS NOT DISTINCT FROM NEW.banned
         AND OLD."banExpires" IS NOT DISTINCT FROM NEW."banExpires" THEN RETURN NEW; END IF;
      changed_user := NEW.id;
    END IF;
  ELSIF TG_TABLE_NAME='guardian_student' THEN
    IF TG_OP='UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status
       AND OLD."verifiedAt" IS NOT DISTINCT FROM NEW."verifiedAt"
       AND OLD."revokedAt" IS NOT DISTINCT FROM NEW."revokedAt" THEN RETURN NEW; END IF;
    IF TG_OP='DELETE' THEN changed_identities := ARRAY[OLD."guardianIdentityId",OLD."studentIdentityId"];
    ELSE changed_identities := ARRAY[NEW."guardianIdentityId",NEW."studentIdentityId"]; END IF;
    affected_sql := pg_catalog.format(
      'SELECT first."conversationId" AS id FROM %1$I.conversation_participant first
       JOIN %1$I.conversation_participant second ON second."conversationId"=first."conversationId"
       JOIN %1$I.conversation c ON c.id=first."conversationId"
       WHERE first."identityId"=($1::uuid[])[1] AND second."identityId"=($1::uuid[])[2]
         AND first."participantType"=''supervising_guardian'' AND second."participantType"=''member''
         AND c."conversationType"=''supervised''',TG_TABLE_SCHEMA);
  ELSIF TG_TABLE_NAME='user_block' THEN
    IF TG_OP='DELETE' THEN changed_identities := ARRAY[OLD."blockerIdentityId",OLD."blockedIdentityId"];
    ELSE changed_identities := ARRAY[NEW."blockerIdentityId",NEW."blockedIdentityId"]; END IF;
    affected_sql := pg_catalog.format(
      'SELECT first."conversationId" AS id FROM %1$I.conversation_participant first
       JOIN %1$I.conversation_participant second ON second."conversationId"=first."conversationId"
       WHERE first."identityId"=($1::uuid[])[1] AND second."identityId"=($1::uuid[])[2]',TG_TABLE_SCHEMA);
  END IF;
  IF target_users IS NULL THEN
    IF changed_conversation IS NOT NULL THEN affected_sql := 'SELECT $2::uuid AS id';
    ELSIF changed_user IS NOT NULL THEN
      EXECUTE pg_catalog.format('SELECT pg_catalog.array_agg(id) FROM %I.messaging_identity WHERE "userId"=$1',TG_TABLE_SCHEMA)
        INTO changed_identities USING changed_user;
      affected_sql := pg_catalog.format('SELECT "conversationId" AS id FROM %I.conversation_participant WHERE "identityId"=ANY($1::uuid[])',TG_TABLE_SCHEMA);
    END IF;
    EXECUTE pg_catalog.format(
      'WITH affected AS (%1$s), targets AS (
         SELECT identity."userId" AS id FROM affected
         JOIN %2$I.conversation_participant participant ON participant."conversationId"=affected.id
         JOIN %2$I.messaging_identity identity ON identity.id=participant."identityId"
         WHERE (participant.status=''active'' AND participant."leftAt" IS NULL) OR identity.id=ANY($1::uuid[])
         UNION SELECT "userId" FROM %2$I.messaging_identity WHERE id=ANY($1::uuid[])
         UNION SELECT $3::text
       ) SELECT pg_catalog.array_agg(account.id ORDER BY account.id) FROM targets
         JOIN %2$I."user" account ON account.id=targets.id WHERE account.id IS DISTINCT FROM $4::text',affected_sql,TG_TABLE_SCHEMA)
      INTO target_users USING changed_identities,changed_conversation,changed_user,excluded_user;
  END IF;
  EXECUTE pg_catalog.format('SELECT %I.messaging_append_sync_change($1,$2,$3)',TG_TABLE_SCHEMA)
    USING TG_TABLE_SCHEMA,target_users,scope_conversation;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER messaging_message_sync_changed AFTER INSERT ON message
FOR EACH ROW EXECUTE FUNCTION messaging_record_sync_change();
CREATE TRIGGER messaging_participant_sync_changed
AFTER INSERT OR DELETE OR UPDATE OF status,"leftAt","lastReadSequence","archivedAt" ON conversation_participant
FOR EACH ROW EXECUTE FUNCTION messaging_record_sync_change();
CREATE TRIGGER messaging_profile_sync_changed
AFTER INSERT OR DELETE OR UPDATE OF "ageCategory","tutorVerificationStatus","messagingStatus" ON messaging_profile
FOR EACH ROW EXECUTE FUNCTION messaging_record_sync_change();
CREATE TRIGGER messaging_guardian_sync_changed
AFTER INSERT OR DELETE OR UPDATE OF status,"verifiedAt","revokedAt" ON guardian_student
FOR EACH ROW EXECUTE FUNCTION messaging_record_sync_change();
CREATE TRIGGER messaging_block_sync_changed AFTER INSERT OR DELETE ON user_block
FOR EACH ROW EXECUTE FUNCTION messaging_record_sync_change();
CREATE TRIGGER messaging_conversation_sync_changed AFTER UPDATE OF status ON conversation
FOR EACH ROW EXECUTE FUNCTION messaging_record_sync_change();
CREATE TRIGGER messaging_user_sync_changed AFTER UPDATE OF role,banned,"banExpires" ON "user"
FOR EACH ROW EXECUTE FUNCTION messaging_record_sync_change();
CREATE TRIGGER messaging_user_sync_before_delete BEFORE DELETE ON "user"
FOR EACH ROW EXECUTE FUNCTION messaging_record_sync_change();
