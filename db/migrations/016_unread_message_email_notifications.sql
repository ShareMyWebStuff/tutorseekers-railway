-- Optional unread-message emails. No historical message or preference backfill.
ALTER TABLE account_presence_preference
  ADD COLUMN "emailNotificationsEnabled" boolean NOT NULL DEFAULT false,
  ADD COLUMN "emailNotificationGeneration" bigint NOT NULL DEFAULT 0 CHECK ("emailNotificationGeneration">=0);

CREATE OR REPLACE FUNCTION account_presence_preference_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE account_exists boolean;
BEGIN
  IF TG_OP='DELETE' THEN
    EXECUTE pg_catalog.format('SELECT EXISTS(SELECT 1 FROM %I."user" WHERE id=$1)',TG_TABLE_SCHEMA) INTO account_exists USING OLD."userId";
    IF account_exists THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Preference ownership cannot be reset.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='INSERT' THEN
    NEW.version:=CASE WHEN NEW."shareOnlinePresence" OR NEW."sendReadReceipts" OR NEW."browserNotificationsEnabled" OR NEW."emailNotificationsEnabled" THEN 1 ELSE 0 END;
    NEW."readReceiptGeneration":=CASE WHEN NEW."sendReadReceipts" THEN 1 ELSE 0 END;
    NEW."emailNotificationGeneration":=CASE WHEN NEW."emailNotificationsEnabled" THEN 1 ELSE 0 END;
  ELSE
    IF OLD."userId" IS DISTINCT FROM NEW."userId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Preference ownership cannot be rewritten.'; END IF;
    NEW.version:=OLD.version+CASE WHEN OLD."shareOnlinePresence" IS DISTINCT FROM NEW."shareOnlinePresence" OR OLD."sendReadReceipts" IS DISTINCT FROM NEW."sendReadReceipts" OR OLD."browserNotificationsEnabled" IS DISTINCT FROM NEW."browserNotificationsEnabled" OR OLD."emailNotificationsEnabled" IS DISTINCT FROM NEW."emailNotificationsEnabled" THEN 1 ELSE 0 END;
    NEW."readReceiptGeneration":=OLD."readReceiptGeneration"+CASE WHEN OLD."sendReadReceipts" IS DISTINCT FROM NEW."sendReadReceipts" THEN 1 ELSE 0 END;
    NEW."emailNotificationGeneration":=OLD."emailNotificationGeneration"+CASE WHEN OLD."emailNotificationsEnabled" IS DISTINCT FROM NEW."emailNotificationsEnabled" THEN 1 ELSE 0 END;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE email_notification_recipient (
  "userId" text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  "nextAvailableAt" timestamptz,
  "currentBatchId" uuid,
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX email_recipient_due_idx ON email_notification_recipient ("nextAvailableAt","userId") WHERE "nextAvailableAt" IS NOT NULL;

CREATE TABLE email_notification_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "recipientUserId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "preferenceGeneration" bigint NOT NULL CHECK ("preferenceGeneration">=0),
  status text NOT NULL CHECK (status IN ('pending','leased','sent','captured','cancelled','suppressed','failed')),
  "addressFingerprint" text CHECK ("addressFingerprint" ~ '^[a-f0-9]{64}$'),
  "requestFingerprint" text CHECK ("requestFingerprint" ~ '^[a-f0-9]{64}$'),
  "attemptCount" integer NOT NULL DEFAULT 0 CHECK ("attemptCount" BETWEEN 0 AND 10),
  "availableAt" timestamptz NOT NULL,
  "leaseToken" uuid,
  "lastAttemptToken" uuid,
  "attemptTokens" uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality("attemptTokens")<=10),
  "leaseUntil" timestamptz,
  "firstAttemptAt" timestamptz,
  "expiresAt" timestamptz,
  "acceptanceUncertain" boolean NOT NULL DEFAULT false,
  "priorUncertain" boolean NOT NULL DEFAULT false,
  "deliveryReservedAt" timestamptz,
  "priorReservedAt" timestamptz,
  "providerMessageId" text UNIQUE CHECK (length("providerMessageId") BETWEEN 1 AND 200),
  "failureCategory" text CHECK ("failureCategory" IS NULL OR "failureCategory" IN ('read','preference','eligibility','suppression','address_changed','configuration_changed','temporary','rate_limit','configuration','recipient','permanent','expired','cancelled','frequency','delay')),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "completedAt" timestamptz,
  "sentAt" timestamptz,
  CHECK ((status='leased' AND "leaseToken" IS NOT NULL AND "leaseUntil" IS NOT NULL) OR (status<>'leased' AND "leaseToken" IS NULL AND "leaseUntil" IS NULL)),
  CHECK (NOT "acceptanceUncertain" OR "deliveryReservedAt" IS NOT NULL)
);
ALTER TABLE email_notification_recipient ADD CONSTRAINT email_recipient_current_batch_fk FOREIGN KEY ("currentBatchId") REFERENCES email_notification_batch(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX email_batch_active_recipient_idx ON email_notification_batch ("recipientUserId") WHERE status IN ('pending','leased');
CREATE INDEX email_batch_recipient_frequency_idx ON email_notification_batch ("recipientUserId",(COALESCE("sentAt","deliveryReservedAt")) DESC) WHERE "sentAt" IS NOT NULL OR "acceptanceUncertain";
CREATE INDEX email_batch_retention_idx ON email_notification_batch ("completedAt",id) WHERE "completedAt" IS NOT NULL;
CREATE INDEX email_batch_lease_idx ON email_notification_batch ("leaseUntil",id) WHERE status='leased';
CREATE INDEX email_batch_uncertain_time_idx ON email_notification_batch ((COALESCE("sentAt","deliveryReservedAt"))) WHERE "acceptanceUncertain";

CREATE TABLE email_notification_intent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "recipientUserId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "messageId" uuid NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  "conversationId" uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  sequence bigint NOT NULL CHECK (sequence>0),
  "preferenceGeneration" bigint NOT NULL CHECK ("preferenceGeneration">=0),
  "dueAt" timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','covered','captured','cancelled','suppressed','failed')),
  "batchId" uuid REFERENCES email_notification_batch(id) ON DELETE SET NULL,
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "completedAt" timestamptz,
  "suppressionReason" text CHECK ("suppressionReason" IS NULL OR "suppressionReason" IN ('read','preference','eligibility','suppression','address_changed','configuration_changed','recipient','permanent','expired','cancelled','temporary','rate_limit','configuration')),
  UNIQUE ("recipientUserId","messageId")
);
CREATE INDEX email_intent_recipient_pending_idx ON email_notification_intent ("recipientUserId","dueAt",id) WHERE status='pending';
CREATE INDEX email_intent_pending_due_idx ON email_notification_intent ("dueAt",id) WHERE status='pending';
CREATE INDEX email_intent_batch_idx ON email_notification_intent ("batchId",id) WHERE status='processing';
CREATE INDEX email_intent_message_idx ON email_notification_intent ("messageId");
CREATE INDEX email_intent_retention_idx ON email_notification_intent ("completedAt",id) WHERE "completedAt" IS NOT NULL;
CREATE INDEX email_intent_reason_idx ON email_notification_intent ("suppressionReason","completedAt") WHERE "completedAt" IS NOT NULL;

CREATE TABLE email_notification_suppression (
  "addressFingerprint" text PRIMARY KEY CHECK ("addressFingerprint" ~ '^[a-f0-9]{64}$'),
  reason text NOT NULL CHECK (reason IN ('bounced','complained','recipient')),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE email_notification_webhook_event (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 256),
  "providerMessageId" text NOT NULL CHECK (length("providerMessageId") BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('bounced','complained')),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX email_webhook_provider_idx ON email_notification_webhook_event ("providerMessageId",kind);
CREATE INDEX email_webhook_retention_idx ON email_notification_webhook_event ("createdAt",id);

CREATE FUNCTION messaging_cancel_email_notifications(schema_name text,user_id text,reason text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF schema_name IS NULL OR schema_name='' OR reason NOT IN ('preference','address_changed') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid email cancellation scope.'; END IF;
  EXECUTE pg_catalog.format('UPDATE %I.email_notification_recipient SET "nextAvailableAt"=NULL,"currentBatchId"=NULL,"updatedAt"=clock_timestamp() WHERE "userId"=$1',schema_name) USING user_id;
  EXECUTE pg_catalog.format('UPDATE %I.email_notification_batch SET status=''cancelled'',"failureCategory"=$2,"leaseToken"=NULL,"leaseUntil"=NULL,"completedAt"=clock_timestamp(),"updatedAt"=clock_timestamp() WHERE "recipientUserId"=$1 AND status IN (''pending'',''leased'')',schema_name) USING user_id,reason;
  EXECUTE pg_catalog.format('UPDATE %I.email_notification_intent SET status=''cancelled'',"suppressionReason"=$2,"completedAt"=clock_timestamp() WHERE "recipientUserId"=$1 AND status IN (''pending'',''processing'')',schema_name) USING user_id,reason;
END;
$$;
CREATE FUNCTION messaging_email_preference_withdrawn() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF OLD."emailNotificationsEnabled" AND NOT NEW."emailNotificationsEnabled" THEN
    EXECUTE pg_catalog.format('SELECT %I.messaging_cancel_email_notifications($1,$2,$3)',TG_TABLE_SCHEMA) USING TG_TABLE_SCHEMA,NEW."userId",'preference';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_email_preference_withdrawn AFTER UPDATE OF "emailNotificationsEnabled" ON account_presence_preference FOR EACH ROW EXECUTE FUNCTION messaging_email_preference_withdrawn();
CREATE FUNCTION messaging_email_address_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF OLD.email IS DISTINCT FROM NEW.email OR OLD."emailVerified" IS DISTINCT FROM NEW."emailVerified" THEN
    EXECUTE pg_catalog.format('SELECT %I.messaging_cancel_email_notifications($1,$2,$3)',TG_TABLE_SCHEMA) USING TG_TABLE_SCHEMA,NEW.id,'address_changed';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_email_address_changed AFTER UPDATE OF email,"emailVerified" ON "user" FOR EACH ROW EXECUTE FUNCTION messaging_email_address_changed();

ALTER TABLE messaging_api_rate_limit DROP CONSTRAINT messaging_api_rate_limit_action_check;
ALTER TABLE messaging_api_rate_limit ADD CONSTRAINT messaging_api_rate_limit_action_check CHECK (action IN ('browse','recipients','create','send','read','archive','unread','draft-access','sync','privacy-read','privacy-write','delivery','receipts','push-status','push-preferences','push-register','push-remove','email-status','email-preferences'));
