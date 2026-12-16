-- Explicit consent and bounded exact coverage; never backfill private reads.
ALTER TABLE account_presence_preference
  ADD COLUMN "sendReadReceipts" boolean NOT NULL DEFAULT false,
  ADD COLUMN "readReceiptGeneration" bigint NOT NULL DEFAULT 0 CHECK ("readReceiptGeneration">=0);
ALTER TABLE conversation
  ADD COLUMN "receiptPolicyGeneration" bigint NOT NULL DEFAULT 0 CHECK ("receiptPolicyGeneration">=0),
  ADD COLUMN "receiptRevision" bigint NOT NULL DEFAULT 0 CHECK ("receiptRevision">=0);

CREATE FUNCTION messaging_receipt_range_count(value int8multirange) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog
AS 'SELECT count(*)::integer FROM pg_catalog.unnest(value)';
CREATE TABLE conversation_receipt (
  "conversationId" uuid NOT NULL,
  "identityId" uuid NOT NULL,
  "policyGeneration" bigint NOT NULL CHECK ("policyGeneration">=0),
  "deliveredRanges" int8multirange NOT NULL DEFAULT '{}',
  "readReceiptGeneration" bigint NOT NULL DEFAULT 0 CHECK ("readReceiptGeneration">=0),
  "readRanges" int8multirange NOT NULL DEFAULT '{}',
  PRIMARY KEY ("conversationId","identityId"),
  FOREIGN KEY ("conversationId","identityId") REFERENCES conversation_participant ("conversationId","identityId") ON DELETE CASCADE,
  CHECK ("deliveredRanges" <@ int8multirange(int8range(1,NULL,'[)'))),
  CHECK ("readRanges" <@ "deliveredRanges"),
  CHECK (messaging_receipt_range_count("deliveredRanges")<=256 AND messaging_receipt_range_count("readRanges")<=256)
);
CREATE INDEX conversation_receipt_identity_idx ON conversation_receipt ("identityId","conversationId");

CREATE OR REPLACE FUNCTION account_presence_preference_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE account_exists boolean;
BEGIN
  IF TG_OP='DELETE' THEN
    EXECUTE pg_catalog.format('SELECT EXISTS(SELECT 1 FROM %I."user" WHERE id=$1)',TG_TABLE_SCHEMA) INTO account_exists USING OLD."userId";
    IF account_exists THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Presence preference ownership cannot be reset.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='INSERT' THEN
    NEW.version:=CASE WHEN NEW."shareOnlinePresence" OR NEW."sendReadReceipts" THEN 1 ELSE 0 END;
    NEW."readReceiptGeneration":=CASE WHEN NEW."sendReadReceipts" THEN 1 ELSE 0 END;
  ELSE
    IF OLD."userId" IS DISTINCT FROM NEW."userId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Presence preference ownership cannot be rewritten.'; END IF;
    NEW.version:=OLD.version+CASE WHEN OLD."shareOnlinePresence" IS DISTINCT FROM NEW."shareOnlinePresence" OR OLD."sendReadReceipts" IS DISTINCT FROM NEW."sendReadReceipts" THEN 1 ELSE 0 END;
    NEW."readReceiptGeneration":=OLD."readReceiptGeneration"+CASE WHEN OLD."sendReadReceipts" IS DISTINCT FROM NEW."sendReadReceipts" THEN 1 ELSE 0 END;
  END IF;
  RETURN NEW;
END;
$$;

-- Preserve the original three-argument append API and its grants. Receipt-only
-- work uses the same heads, transaction ordering, cap, floor and retention.
ALTER TABLE messaging_sync_change DROP CONSTRAINT messaging_sync_change_kind_check;
ALTER TABLE messaging_sync_change DROP CONSTRAINT messaging_sync_change_check;
ALTER TABLE messaging_sync_change ADD CONSTRAINT messaging_sync_change_kind_check CHECK (kind IN ('conversation','workspace','receipts'));
ALTER TABLE messaging_sync_change ADD CONSTRAINT messaging_sync_change_check CHECK ((kind='workspace')=("conversationId" IS NULL));
CREATE FUNCTION messaging_append_sync_change_kind(schema_name text,recipient_user_ids text[],scope_conversation uuid,change_kind text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE locked_users text[];
BEGIN
  IF schema_name IS NULL OR schema_name='' OR change_kind NOT IN ('conversation','workspace','receipts') OR ((change_kind='workspace') IS DISTINCT FROM (scope_conversation IS NULL)) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid recovery scope.';
  END IF;
  IF recipient_user_ids IS NULL OR pg_catalog.cardinality(recipient_user_ids)=0 THEN RETURN; END IF;
  EXECUTE pg_catalog.format('INSERT INTO %1$I.messaging_sync_state ("userId") SELECT id FROM %1$I."user" WHERE id=ANY($1) ORDER BY id ON CONFLICT ("userId") DO NOTHING',schema_name) USING recipient_user_ids;
  EXECUTE pg_catalog.format('SELECT pg_catalog.array_agg(locked."userId" ORDER BY locked."userId") FROM (SELECT "userId" FROM %1$I.messaging_sync_state WHERE "userId"=ANY($1) ORDER BY "userId" FOR UPDATE) locked',schema_name) INTO locked_users USING recipient_user_ids;
  IF locked_users IS NULL THEN RETURN; END IF;
  EXECUTE pg_catalog.format('WITH advanced AS (
    UPDATE %1$I.messaging_sync_state head SET version=head.version+1,"retainedThrough"=GREATEST(head."retainedThrough",head.version+1-10000)
    WHERE head."userId"=ANY($1) RETURNING head."userId",head.version,head."retainedThrough"
  ),recorded AS (
    INSERT INTO %1$I.messaging_sync_change ("userId",version,kind,"conversationId") SELECT "userId",version,$3,$2 FROM advanced RETURNING version
  ) DELETE FROM %1$I.messaging_sync_change old USING advanced WHERE old."userId"=advanced."userId" AND old.version<=advanced."retainedThrough"',schema_name)
  USING locked_users,scope_conversation,change_kind;
END;
$$;
CREATE OR REPLACE FUNCTION messaging_append_sync_change(schema_name text,recipient_user_ids text[],scope_conversation uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  EXECUTE pg_catalog.format('SELECT %I.messaging_append_sync_change_kind($1,$2,$3,$4)',schema_name)
    USING schema_name,recipient_user_ids,scope_conversation,CASE WHEN scope_conversation IS NULL THEN 'workspace' ELSE 'conversation' END;
END;
$$;
CREATE FUNCTION messaging_append_receipt_sync_change(schema_name text,recipient_user_ids text[],scope_conversation uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  EXECUTE pg_catalog.format('SELECT %I.messaging_append_sync_change_kind($1,$2,$3,''receipts'')',schema_name) USING schema_name,recipient_user_ids,scope_conversation;
END;
$$;

CREATE FUNCTION messaging_receipt_preference_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE peers text[]; payload text;
BEGIN
  IF (TG_OP='INSERT' AND NEW."sendReadReceipts" IS FALSE) OR (TG_OP='UPDATE' AND OLD."sendReadReceipts" IS NOT DISTINCT FROM NEW."sendReadReceipts") THEN RETURN NEW; END IF;
  -- Only counterpart accounts with actual receipt state need a withdrawal
  -- reconciliation. No private cursor, body or reading time is encoded.
  EXECUTE pg_catalog.format('SELECT pg_catalog.array_agg(DISTINCT peer."userId" ORDER BY peer."userId")
    FROM %1$I.messaging_identity own JOIN %1$I.conversation_receipt receipt ON receipt."identityId"=own.id
    JOIN %1$I.conversation c ON c.id=receipt."conversationId" AND c."conversationType"=''direct''
    JOIN %1$I.conversation_participant member ON member."conversationId"=c.id AND member."identityId"<>own.id
    JOIN %1$I.messaging_identity peer ON peer.id=member."identityId"
    WHERE own."userId"=$1 AND peer."userId" IS NOT NULL',TG_TABLE_SCHEMA) INTO peers USING NEW."userId";
  EXECUTE pg_catalog.format('SELECT %I.messaging_append_sync_change($1,$2,NULL)',TG_TABLE_SCHEMA) USING TG_TABLE_SCHEMA,peers;
  payload:=pg_catalog.json_build_object('version',1,'eventId',pg_catalog.gen_random_uuid()::text,'type','receipts.preference_changed',
    'occurredAt',pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'userId',NEW."userId")::text;
  IF pg_catalog.octet_length(payload)<=2048 THEN PERFORM pg_catalog.pg_notify('tutorseekers_realtime',payload); END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_receipt_preference_changed AFTER INSERT OR UPDATE ON account_presence_preference
FOR EACH ROW EXECUTE FUNCTION messaging_receipt_preference_changed();

-- This is a capability epoch, not a time or read position. It advances on
-- targeted changes that can retire a receipt permission, including direct
-- blocks and closure which intentionally do not change private read access.
CREATE FUNCTION messaging_advance_receipt_policy_generation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE identities uuid[]; changed_user text; changed_conversation uuid; affected text;
BEGIN
  IF TG_TABLE_NAME='conversation' THEN
    IF OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
    NEW."receiptPolicyGeneration":=OLD."receiptPolicyGeneration"+1; NEW."receiptRevision":=OLD."receiptRevision"+1; RETURN NEW;
  ELSIF TG_TABLE_NAME='messaging_profile' THEN
    IF TG_OP='UPDATE' AND OLD."ageCategory" IS NOT DISTINCT FROM NEW."ageCategory" AND OLD."tutorVerificationStatus" IS NOT DISTINCT FROM NEW."tutorVerificationStatus" AND OLD."messagingStatus" IS NOT DISTINCT FROM NEW."messagingStatus" THEN RETURN NEW; END IF;
    IF TG_OP='DELETE' THEN changed_user:=OLD."userId"; ELSE changed_user:=NEW."userId"; END IF;
  ELSIF TG_TABLE_NAME='user' THEN
    IF TG_OP='UPDATE' AND OLD.role IS NOT DISTINCT FROM NEW.role AND OLD.banned IS NOT DISTINCT FROM NEW.banned AND OLD."banExpires" IS NOT DISTINCT FROM NEW."banExpires" THEN RETURN NEW; END IF;
    IF TG_OP='DELETE' THEN changed_user:=OLD.id; ELSE changed_user:=NEW.id; END IF;
  ELSIF TG_TABLE_NAME='messaging_identity' THEN
    IF OLD."userId" IS NOT DISTINCT FROM NEW."userId" THEN RETURN NEW; END IF;
    identities:=ARRAY[NEW.id];
  ELSIF TG_TABLE_NAME='conversation_participant' THEN
    IF TG_OP='UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status AND OLD."leftAt" IS NOT DISTINCT FROM NEW."leftAt" THEN RETURN NEW; END IF;
    IF TG_OP='DELETE' THEN changed_conversation:=OLD."conversationId"; ELSE changed_conversation:=NEW."conversationId"; END IF;
  ELSE
    IF TG_OP='DELETE' THEN identities:=ARRAY[OLD."blockerIdentityId",OLD."blockedIdentityId"]; ELSE identities:=ARRAY[NEW."blockerIdentityId",NEW."blockedIdentityId"]; END IF;
    affected:=pg_catalog.format('SELECT first."conversationId" AS id FROM %1$I.conversation_participant first JOIN %1$I.conversation_participant second ON second."conversationId"=first."conversationId" WHERE first."identityId"=($1::uuid[])[1] AND second."identityId"=($1::uuid[])[2]',TG_TABLE_SCHEMA);
  END IF;
  IF changed_user IS NOT NULL THEN
    affected:=pg_catalog.format('SELECT member."conversationId" AS id FROM %1$I.messaging_identity identity JOIN %1$I.conversation_participant member ON member."identityId"=identity.id WHERE identity."userId"=$2',TG_TABLE_SCHEMA);
  ELSIF changed_conversation IS NOT NULL THEN affected:='SELECT $3::uuid AS id';
  ELSIF affected IS NULL THEN affected:=pg_catalog.format('SELECT "conversationId" AS id FROM %I.conversation_participant WHERE "identityId"=ANY($1)',TG_TABLE_SCHEMA); END IF;
  EXECUTE pg_catalog.format('WITH affected AS MATERIALIZED (SELECT c.id FROM %1$I.conversation c WHERE c."conversationType"=''direct'' AND c.id IN(%2$s) ORDER BY c.id FOR UPDATE)
    UPDATE %1$I.conversation c SET "receiptPolicyGeneration"=c."receiptPolicyGeneration"+1,"receiptRevision"=c."receiptRevision"+1 FROM affected WHERE c.id=affected.id',TG_TABLE_SCHEMA,affected)
    USING identities,changed_user,changed_conversation;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
CREATE TRIGGER messaging_receipt_conversation_policy BEFORE UPDATE OF status ON conversation FOR EACH ROW EXECUTE FUNCTION messaging_advance_receipt_policy_generation();
CREATE TRIGGER messaging_receipt_profile_policy AFTER INSERT OR UPDATE OR DELETE ON messaging_profile FOR EACH ROW EXECUTE FUNCTION messaging_advance_receipt_policy_generation();
CREATE TRIGGER messaging_receipt_user_policy AFTER UPDATE OF role,banned,"banExpires" ON "user" FOR EACH ROW EXECUTE FUNCTION messaging_advance_receipt_policy_generation();
CREATE TRIGGER messaging_receipt_user_delete_policy BEFORE DELETE ON "user" FOR EACH ROW EXECUTE FUNCTION messaging_advance_receipt_policy_generation();
CREATE TRIGGER messaging_receipt_identity_policy AFTER UPDATE OF "userId" ON messaging_identity FOR EACH ROW EXECUTE FUNCTION messaging_advance_receipt_policy_generation();
CREATE TRIGGER messaging_receipt_participant_policy AFTER INSERT OR UPDATE OR DELETE ON conversation_participant FOR EACH ROW EXECUTE FUNCTION messaging_advance_receipt_policy_generation();
CREATE TRIGGER messaging_receipt_block_policy AFTER INSERT OR DELETE ON user_block FOR EACH ROW EXECUTE FUNCTION messaging_advance_receipt_policy_generation();

ALTER TABLE messaging_api_rate_limit DROP CONSTRAINT messaging_api_rate_limit_action_check;
ALTER TABLE messaging_api_rate_limit ADD CONSTRAINT messaging_api_rate_limit_action_check
CHECK (action IN ('browse','recipients','create','send','read','archive','unread','draft-access','sync','privacy-read','privacy-write','delivery','receipts'));
