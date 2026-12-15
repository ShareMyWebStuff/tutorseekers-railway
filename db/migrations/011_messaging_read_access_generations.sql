-- A durable, content-free revocation marker survives missed NOTIFY signals and
-- revoke/restore races. No draft content is persisted. Existing values stay0.
ALTER TABLE conversation_participant
  ADD COLUMN "readAccessGeneration" bigint NOT NULL DEFAULT 0
  CHECK ("readAccessGeneration" >= 0);

ALTER TABLE messaging_api_rate_limit
  DROP CONSTRAINT messaging_api_rate_limit_action_check;
ALTER TABLE messaging_api_rate_limit
  ADD CONSTRAINT messaging_api_rate_limit_action_check
  CHECK (action IN ('browse','recipients','create','send','read','archive','unread','draft-access'));

-- Ownership keys cannot move a profile or block around the targeted tracking
-- triggers. Supported profile edits and block INSERT/DELETE stay unchanged.
CREATE FUNCTION messaging_guard_read_access_ownership() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Messaging access ownership cannot be rewritten.';
END;
$$;
CREATE TRIGGER messaging_profile_access_owner_guard
BEFORE UPDATE OF "userId" ON messaging_profile
FOR EACH ROW WHEN (OLD."userId" IS DISTINCT FROM NEW."userId")
EXECUTE FUNCTION messaging_guard_read_access_ownership();
CREATE TRIGGER messaging_block_access_owner_guard
BEFORE UPDATE OF "blockerIdentityId","blockedIdentityId" ON user_block
FOR EACH ROW WHEN (OLD."blockerIdentityId" IS DISTINCT FROM NEW."blockerIdentityId" OR OLD."blockedIdentityId" IS DISTINCT FROM NEW."blockedIdentityId")
EXECUTE FUNCTION messaging_guard_read_access_ownership();

CREATE FUNCTION messaging_advance_read_access_generation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  changed_identities uuid[];
  changed_conversation uuid;
  changed_user text;
  affected_sql text;
  read_policy text;
BEGIN
  IF TG_TABLE_NAME = 'messaging_profile' THEN
    IF TG_OP = 'UPDATE' AND OLD."ageCategory" IS NOT DISTINCT FROM NEW."ageCategory"
       AND OLD."tutorVerificationStatus" IS NOT DISTINCT FROM NEW."tutorVerificationStatus"
       AND OLD."messagingStatus" IS NOT DISTINCT FROM NEW."messagingStatus" THEN RETURN NEW; END IF;
    IF TG_OP = 'DELETE' THEN changed_user := OLD."userId"; ELSE changed_user := NEW."userId"; END IF;
  ELSIF TG_TABLE_NAME = 'user' THEN
    changed_user := NEW.id;
  ELSIF TG_TABLE_NAME = 'messaging_identity' THEN
    changed_identities := ARRAY[NEW.id];
  ELSIF TG_TABLE_NAME IN ('conversation','conversation_participant') THEN
    IF TG_TABLE_NAME = 'conversation_participant' THEN
      IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status AND OLD."leftAt" IS NOT DISTINCT FROM NEW."leftAt" THEN RETURN NEW; END IF;
      changed_conversation := NEW."conversationId";
    ELSE changed_conversation := NEW.id; END IF;
    affected_sql := 'SELECT $2::uuid AS id';
  ELSE
    IF TG_TABLE_NAME = 'guardian_student' THEN
      IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status
         AND OLD."verifiedAt" IS NOT DISTINCT FROM NEW."verifiedAt"
         AND OLD."revokedAt" IS NOT DISTINCT FROM NEW."revokedAt" THEN RETURN NEW; END IF;
      IF TG_OP = 'DELETE' THEN changed_identities := ARRAY[OLD."guardianIdentityId",OLD."studentIdentityId"];
      ELSE changed_identities := ARRAY[NEW."guardianIdentityId",NEW."studentIdentityId"]; END IF;
    ELSE
      IF TG_OP = 'DELETE' THEN changed_identities := ARRAY[OLD."blockerIdentityId",OLD."blockedIdentityId"];
      ELSE changed_identities := ARRAY[NEW."blockerIdentityId",NEW."blockedIdentityId"]; END IF;
    END IF;
    affected_sql := pg_catalog.format(
      'SELECT first."conversationId" AS id FROM %1$I.conversation_participant first
       JOIN %1$I.conversation_participant second ON second."conversationId"=first."conversationId"
       JOIN %1$I.conversation c ON c.id=first."conversationId"
       WHERE first."identityId"=($1::uuid[])[1] AND second."identityId"=($1::uuid[])[2]
         AND c."conversationType"=''supervised''', TG_TABLE_SCHEMA);
  END IF;
  IF changed_user IS NOT NULL THEN
    affected_sql := pg_catalog.format('SELECT p."conversationId" AS id FROM %1$I.messaging_identity i JOIN %1$I.conversation_participant p ON p."identityId"=i.id WHERE i."userId"=$3', TG_TABLE_SCHEMA);
  ELSIF affected_sql IS NULL THEN
    affected_sql := pg_catalog.format('SELECT "conversationId" AS id FROM %I.conversation_participant WHERE "identityId"=ANY($1::uuid[])', TG_TABLE_SCHEMA);
  END IF;

  -- BEGIN CANONICAL READ POLICY: generated from conversationAccessSql with
  -- recipient as the actor. The parity test prevents a second policy matrix.
  -- Future policy changes require an additive migration updating this snapshot.
  read_policy := pg_catalog.format($read_policy$
(
    c.status IN ('active','closed')
    AND EXISTS (
    SELECT 1 FROM %1$I.conversation_participant p
    JOIN %1$I.messaging_identity i ON i.id=p."identityId"
    JOIN %1$I."user" u ON u.id=i."userId"
    JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=c.id AND i."userId"=recipient.id AND p.status='active' AND p."leftAt" IS NULL
  )
    AND NOT EXISTS (
      SELECT 1 FROM %1$I.conversation_participant p
      LEFT JOIN %1$I.messaging_identity i ON i.id=p."identityId"
      LEFT JOIN %1$I."user" u ON u.id=i."userId"
      LEFT JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
      WHERE p."conversationId"=c.id AND (
        p.status<>'active' OR p."leftAt" IS NOT NULL OR u.id IS NULL
        OR profile."messagingStatus" IS DISTINCT FROM 'enabled'
        OR (u.banned IS TRUE AND (u."banExpires" IS NULL OR u."banExpires">clock_timestamp()))
      )
    )
    AND (
      (c."conversationType"='direct'
        AND (SELECT count(*) FROM %1$I.conversation_participant p WHERE p."conversationId"=c.id)=2
        AND EXISTS (
    SELECT 1 FROM %1$I.conversation_participant p
    JOIN %1$I.messaging_identity i ON i.id=p."identityId"
    JOIN %1$I."user" u ON u.id=i."userId"
    JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=c.id AND p."participantType"='member' AND u.role='tutor' AND profile."ageCategory"='adult' AND profile."tutorVerificationStatus"='verified'
  ) AND EXISTS (
    SELECT 1 FROM %1$I.conversation_participant p
    JOIN %1$I.messaging_identity i ON i.id=p."identityId"
    JOIN %1$I."user" u ON u.id=i."userId"
    JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=c.id AND p."participantType"='member' AND u.role IN ('student','parent_guardian') AND profile."ageCategory"='adult'
  )
        AND EXISTS (
    SELECT 1 FROM %1$I.conversation_participant p
    JOIN %1$I.messaging_identity i ON i.id=p."identityId"
    JOIN %1$I."user" u ON u.id=i."userId"
    JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=c.id AND p."identityId"=c."createdByIdentityId" AND u.role IN ('student','parent_guardian')
  )
        
      )
      OR (c."conversationType"='supervised'
        AND (SELECT count(*) FROM %1$I.conversation_participant p WHERE p."conversationId"=c.id)=3
        AND EXISTS (
    SELECT 1 FROM %1$I.conversation_participant p
    JOIN %1$I.messaging_identity i ON i.id=p."identityId"
    JOIN %1$I."user" u ON u.id=i."userId"
    JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=c.id AND p."participantType"='member' AND u.role='tutor' AND profile."ageCategory"='adult' AND profile."tutorVerificationStatus"='verified'
  ) AND EXISTS (
    SELECT 1 FROM %1$I.conversation_participant p
    JOIN %1$I.messaging_identity i ON i.id=p."identityId"
    JOIN %1$I."user" u ON u.id=i."userId"
    JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=c.id AND p."participantType"='member' AND u.role='student' AND profile."ageCategory"='under_18'
  ) AND EXISTS (
    SELECT 1 FROM %1$I.conversation_participant p
    JOIN %1$I.messaging_identity i ON i.id=p."identityId"
    JOIN %1$I."user" u ON u.id=i."userId"
    JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=c.id AND p."participantType"='supervising_guardian' AND u.role='parent_guardian' AND profile."ageCategory"='adult'
  )
        AND EXISTS (
    SELECT 1 FROM %1$I.conversation_participant p
    JOIN %1$I.messaging_identity i ON i.id=p."identityId"
    JOIN %1$I."user" u ON u.id=i."userId"
    JOIN %1$I.messaging_profile profile ON profile."userId"=u.id
    WHERE p."conversationId"=c.id AND p."identityId"=c."createdByIdentityId" AND u.role IN ('student','parent_guardian')
  )
        AND EXISTS (
          SELECT 1 FROM %1$I.guardian_student relationship
          JOIN %1$I.conversation_participant guardian ON guardian."identityId"=relationship."guardianIdentityId" AND guardian."conversationId"=c.id AND guardian."participantType"='supervising_guardian'
          JOIN %1$I.conversation_participant student ON student."identityId"=relationship."studentIdentityId" AND student."conversationId"=c.id AND student."participantType"='member'
          JOIN %1$I.messaging_identity student_identity ON student_identity.id=student."identityId"
          JOIN %1$I."user" student_user ON student_user.id=student_identity."userId" AND student_user.role='student'
          WHERE relationship.status='verified' AND relationship."verifiedAt" IS NOT NULL AND relationship."revokedAt" IS NULL
        )
        AND NOT EXISTS (
    SELECT 1 FROM %1$I.user_block b
    JOIN %1$I.conversation_participant blocker ON blocker."identityId"=b."blockerIdentityId" AND blocker."conversationId"=c.id
    JOIN %1$I.conversation_participant blocked ON blocked."identityId"=b."blockedIdentityId" AND blocked."conversationId"=c.id
  )
      )
    )
  )
  $read_policy$, TG_TABLE_SCHEMA);
  -- END CANONICAL READ POLICY
  EXECUTE pg_catalog.format(
    'WITH affected AS (%1$s)
     UPDATE %2$I.conversation_participant target
       SET "readAccessGeneration"=target."readAccessGeneration"+1
     FROM affected JOIN %2$I.conversation c ON c.id=affected.id
     JOIN %2$I.conversation_participant member ON member."conversationId"=c.id
     JOIN %2$I.messaging_identity identity ON identity.id=member."identityId"
     LEFT JOIN %2$I."user" recipient ON recipient.id=identity."userId"
     WHERE target."conversationId"=member."conversationId" AND target."identityId"=member."identityId"
       AND NOT (%3$s)', affected_sql, TG_TABLE_SCHEMA, read_policy)
    USING changed_identities, changed_conversation, changed_user;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER messaging_profile_read_generation
AFTER INSERT OR DELETE OR UPDATE OF "ageCategory","tutorVerificationStatus","messagingStatus" ON messaging_profile
FOR EACH ROW EXECUTE FUNCTION messaging_advance_read_access_generation();
CREATE TRIGGER messaging_user_read_generation
AFTER UPDATE OF role,banned,"banExpires" ON "user"
FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.banned IS DISTINCT FROM NEW.banned OR OLD."banExpires" IS DISTINCT FROM NEW."banExpires")
EXECUTE FUNCTION messaging_advance_read_access_generation();
CREATE TRIGGER messaging_identity_read_generation
AFTER UPDATE OF "userId" ON messaging_identity
FOR EACH ROW WHEN (OLD."userId" IS DISTINCT FROM NEW."userId")
EXECUTE FUNCTION messaging_advance_read_access_generation();
CREATE TRIGGER messaging_participant_read_generation
AFTER INSERT OR UPDATE OF status,"leftAt" ON conversation_participant
FOR EACH ROW EXECUTE FUNCTION messaging_advance_read_access_generation();
CREATE TRIGGER messaging_guardian_read_generation
AFTER INSERT OR DELETE OR UPDATE OF status,"verifiedAt","revokedAt" ON guardian_student
FOR EACH ROW EXECUTE FUNCTION messaging_advance_read_access_generation();
CREATE TRIGGER messaging_block_read_generation
AFTER INSERT OR DELETE ON user_block
FOR EACH ROW EXECUTE FUNCTION messaging_advance_read_access_generation();
CREATE TRIGGER messaging_conversation_read_generation
AFTER UPDATE OF status ON conversation
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND (OLD.status='restricted' OR NEW.status='restricted'))
EXECUTE FUNCTION messaging_advance_read_access_generation();
