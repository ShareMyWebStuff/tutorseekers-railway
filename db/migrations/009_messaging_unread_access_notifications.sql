-- Eligibility/membership changes invalidate only affected application users.
-- Reuse the existing content-free user.access_changed contract; no cached count
-- or durable event record is added. Every notification shares the caller's TX.
CREATE FUNCTION messaging_notify_unread_access_changed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  changed_identities uuid[];
  changed_user text;
  excluded_user text;
  affected_conversation uuid;
  affected_sql text;
  target_user text;
  event_payload text;
  account_exists boolean;
  include_changed boolean := true;
BEGIN
  IF TG_TABLE_NAME = 'messaging_profile' THEN
    IF TG_OP = 'UPDATE' AND OLD."ageCategory" IS NOT DISTINCT FROM NEW."ageCategory"
       AND OLD."tutorVerificationStatus" IS NOT DISTINCT FROM NEW."tutorVerificationStatus"
       AND OLD."messagingStatus" IS NOT DISTINCT FROM NEW."messagingStatus" THEN RETURN NEW; END IF;
    IF TG_OP = 'DELETE' THEN changed_user := OLD."userId"; ELSE changed_user := NEW."userId"; END IF;
    -- Account deletion has its own BEFORE trigger, while identity links exist.
    -- Avoid duplicate counterpart notifications during its profile FK cascade.
    EXECUTE pg_catalog.format('SELECT EXISTS(SELECT 1 FROM %I."user" WHERE id=$1)', TG_TABLE_SCHEMA)
      INTO account_exists USING changed_user;
    IF NOT account_exists THEN RETURN OLD; END IF;
  ELSIF TG_TABLE_NAME = 'user' THEN
    IF TG_OP = 'DELETE' THEN changed_user := OLD.id; ELSE changed_user := NEW.id; END IF;
    -- Migration 005 already invalidates the changed user's role/ban, and its
    -- session-deletion trigger handles that user's account deletion.
    excluded_user := changed_user;
  ELSIF TG_TABLE_NAME = 'guardian_student' THEN
    IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status
       AND OLD."verifiedAt" IS NOT DISTINCT FROM NEW."verifiedAt"
       AND OLD."revokedAt" IS NOT DISTINCT FROM NEW."revokedAt" THEN RETURN NEW; END IF;
    IF TG_OP = 'DELETE' THEN changed_identities := ARRAY[OLD."guardianIdentityId",OLD."studentIdentityId"];
    ELSE changed_identities := ARRAY[NEW."guardianIdentityId",NEW."studentIdentityId"]; END IF;
    affected_sql := pg_catalog.format(
      'SELECT guardian."conversationId" AS id FROM %1$I.conversation_participant guardian
       JOIN %1$I.conversation_participant student ON student."conversationId"=guardian."conversationId"
       JOIN %1$I.conversation c ON c.id=guardian."conversationId"
       WHERE guardian."identityId"=($1::uuid[])[1] AND guardian."participantType"=''supervising_guardian''
         AND student."identityId"=($1::uuid[])[2] AND student."participantType"=''member''
         AND c."conversationType"=''supervised''', TG_TABLE_SCHEMA);
  ELSIF TG_TABLE_NAME = 'conversation_participant' THEN
    IF OLD.status IS NOT DISTINCT FROM NEW.status AND OLD."leftAt" IS NOT DISTINCT FROM NEW."leftAt" THEN RETURN NEW; END IF;
    changed_identities := ARRAY[NEW."identityId"];
    affected_conversation := NEW."conversationId";
    affected_sql := 'SELECT $2::uuid AS id';
  ELSIF TG_TABLE_NAME = 'conversation' THEN
    affected_conversation := NEW.id;
    affected_sql := 'SELECT $2::uuid AS id';
    include_changed := false;
  ELSIF TG_TABLE_NAME = 'user_block' THEN
    IF TG_OP = 'DELETE' THEN changed_identities := ARRAY[OLD."blockerIdentityId",OLD."blockedIdentityId"];
    ELSE changed_identities := ARRAY[NEW."blockerIdentityId",NEW."blockedIdentityId"]; END IF;
    -- Direct blocks prevent future sending but preserve historical read/count
    -- access. Only shared supervised arrangements change unread visibility.
    include_changed := false;
    affected_sql := pg_catalog.format(
      'SELECT blocker."conversationId" AS id FROM %1$I.conversation_participant blocker
       JOIN %1$I.conversation_participant blocked ON blocked."conversationId"=blocker."conversationId"
       JOIN %1$I.conversation c ON c.id=blocker."conversationId"
       WHERE blocker."identityId"=($1::uuid[])[1] AND blocked."identityId"=($1::uuid[])[2]
         AND c."conversationType"=''supervised''', TG_TABLE_SCHEMA);
  END IF;

  IF changed_user IS NOT NULL THEN
    EXECUTE pg_catalog.format('SELECT pg_catalog.array_agg(id) FROM %I.messaging_identity WHERE "userId"=$1', TG_TABLE_SCHEMA)
      INTO changed_identities USING changed_user;
    affected_sql := pg_catalog.format('SELECT "conversationId" AS id FROM %I.conversation_participant WHERE "identityId"=ANY($1::uuid[])', TG_TABLE_SCHEMA);
  END IF;

  FOR target_user IN EXECUTE pg_catalog.format(
    'WITH affected AS (%1$s), targets AS (
       SELECT identity."userId" AS id FROM affected
       JOIN %2$I.conversation_participant participant ON participant."conversationId"=affected.id
       JOIN %2$I.messaging_identity identity ON identity.id=participant."identityId"
       WHERE (participant.status=''active'' AND participant."leftAt" IS NULL) OR identity.id=ANY($1::uuid[])
       UNION SELECT "userId" FROM %2$I.messaging_identity WHERE $5 AND id=ANY($1::uuid[])
       UNION SELECT $3::text WHERE $5
     ) SELECT DISTINCT account.id FROM targets JOIN %2$I."user" account ON account.id=targets.id
       WHERE account.id IS DISTINCT FROM $4::text', affected_sql, TG_TABLE_SCHEMA)
    USING changed_identities, affected_conversation, changed_user, excluded_user, include_changed
  LOOP
    event_payload := pg_catalog.json_build_object(
      'version', 1, 'eventId', pg_catalog.gen_random_uuid()::text,
      'type', 'user.access_changed',
      'occurredAt', pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'userId', target_user
    )::text;
    IF pg_catalog.octet_length(event_payload) <= 2048 THEN
      PERFORM pg_catalog.pg_notify('tutorseekers_realtime', event_payload);
    END IF;
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER messaging_profile_unread_access_changed
AFTER INSERT OR DELETE OR UPDATE OF "ageCategory","tutorVerificationStatus","messagingStatus" ON messaging_profile
FOR EACH ROW EXECUTE FUNCTION messaging_notify_unread_access_changed();

CREATE TRIGGER messaging_guardian_unread_access_changed
AFTER INSERT OR DELETE OR UPDATE OF status,"verifiedAt","revokedAt" ON guardian_student
FOR EACH ROW EXECUTE FUNCTION messaging_notify_unread_access_changed();

CREATE TRIGGER messaging_participant_unread_access_changed
AFTER UPDATE OF status,"leftAt" ON conversation_participant
FOR EACH ROW EXECUTE FUNCTION messaging_notify_unread_access_changed();

CREATE TRIGGER messaging_block_unread_access_changed
AFTER INSERT OR DELETE ON user_block
FOR EACH ROW EXECUTE FUNCTION messaging_notify_unread_access_changed();

CREATE TRIGGER messaging_conversation_unread_access_changed
AFTER UPDATE OF status ON conversation
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND (OLD.status='restricted' OR NEW.status='restricted'))
EXECUTE FUNCTION messaging_notify_unread_access_changed();

CREATE TRIGGER messaging_user_unread_access_changed
AFTER UPDATE OF role,banned,"banExpires" ON "user"
FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.banned IS DISTINCT FROM NEW.banned OR OLD."banExpires" IS DISTINCT FROM NEW."banExpires")
EXECUTE FUNCTION messaging_notify_unread_access_changed();

CREATE TRIGGER messaging_user_unread_before_delete
BEFORE DELETE ON "user"
FOR EACH ROW EXECUTE FUNCTION messaging_notify_unread_access_changed();
