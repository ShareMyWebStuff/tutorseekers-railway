-- Optional generic browser notifications. No historical notification backfill.
ALTER TABLE account_presence_preference
  ADD COLUMN "browserNotificationsEnabled" boolean NOT NULL DEFAULT false;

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
    NEW.version:=CASE WHEN NEW."shareOnlinePresence" OR NEW."sendReadReceipts" OR NEW."browserNotificationsEnabled" THEN 1 ELSE 0 END;
    NEW."readReceiptGeneration":=CASE WHEN NEW."sendReadReceipts" THEN 1 ELSE 0 END;
  ELSE
    IF OLD."userId" IS DISTINCT FROM NEW."userId" THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Preference ownership cannot be rewritten.'; END IF;
    NEW.version:=OLD.version+CASE WHEN OLD."shareOnlinePresence" IS DISTINCT FROM NEW."shareOnlinePresence" OR OLD."sendReadReceipts" IS DISTINCT FROM NEW."sendReadReceipts" OR OLD."browserNotificationsEnabled" IS DISTINCT FROM NEW."browserNotificationsEnabled" THEN 1 ELSE 0 END;
    NEW."readReceiptGeneration":=OLD."readReceiptGeneration"+CASE WHEN OLD."sendReadReceipts" IS DISTINCT FROM NEW."sendReadReceipts" THEN 1 ELSE 0 END;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TABLE push_subscription (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "deviceId" uuid NOT NULL UNIQUE,
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "sessionId" text NOT NULL REFERENCES "session"(id) ON DELETE CASCADE,
  "endpointFingerprint" text NOT NULL UNIQUE CHECK ("endpointFingerprint" ~ '^[a-f0-9]{64}$'),
  "credentialsCiphertext" text NOT NULL CHECK (length("credentialsCiphertext") BETWEEN 1 AND 8192),
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  "preferenceVersion" bigint NOT NULL CHECK ("preferenceVersion">=0),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expiresAt" timestamptz,
  "revokedAt" timestamptz,
  "failureCount" integer NOT NULL DEFAULT 0 CHECK ("failureCount">=0),
  "lastSuccessfulDeliveryAt" timestamptz
);
CREATE INDEX push_subscription_active_user_idx ON push_subscription ("userId",id) WHERE "revokedAt" IS NULL;
CREATE INDEX push_subscription_session_idx ON push_subscription ("sessionId",id);
CREATE INDEX push_subscription_revoked_idx ON push_subscription ("revokedAt",id) WHERE "revokedAt" IS NOT NULL;
CREATE INDEX push_subscription_expiry_idx ON push_subscription ("expiresAt",id) WHERE "expiresAt" IS NOT NULL AND "revokedAt" IS NULL;

-- One durable, monotonic mailbox per subscription generation/conversation.
-- New messages cannot overwrite an active claim's immutable sequence boundary.
CREATE TABLE push_notification_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "notificationId" uuid NOT NULL DEFAULT gen_random_uuid(),
  "subscriptionId" uuid NOT NULL REFERENCES push_subscription(id) ON DELETE CASCADE,
  "subscriptionGeneration" uuid NOT NULL,
  "recipientUserId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "conversationId" uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  "firstSequence" bigint NOT NULL CHECK ("firstSequence">0),
  "lastSequence" bigint NOT NULL CHECK ("lastSequence">="firstSequence"),
  "claimedThrough" bigint,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','leased','completed','suppressed','expired','failed','cancelled')),
  "attemptCount" integer NOT NULL DEFAULT 0 CHECK ("attemptCount" BETWEEN 0 AND 5),
  "availableAt" timestamptz NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "leaseUntil" timestamptz,
  "leaseToken" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "updatedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "processedAt" timestamptz,
  "lastAcceptedAt" timestamptz,
  "nextBatchCreatedAt" timestamptz,
  "failureCategory" text CHECK ("failureCategory" IS NULL OR "failureCategory" IN ('permission','expired','subscription','rate_limit','temporary','configuration','permanent','cancelled')),
  UNIQUE ("subscriptionId","subscriptionGeneration","conversationId"),
  CHECK ((status='leased' AND "leaseToken" IS NOT NULL AND "leaseUntil" IS NOT NULL) OR (status<>'leased' AND "leaseToken" IS NULL AND "leaseUntil" IS NULL))
);
CREATE INDEX push_job_available_idx ON push_notification_job ("availableAt",id) WHERE status='pending';
CREATE INDEX push_job_lease_idx ON push_notification_job ("leaseUntil",id) WHERE status='leased';
CREATE INDEX push_job_expiry_idx ON push_notification_job ("expiresAt",id) WHERE status IN ('pending','leased');
CREATE INDEX push_job_recipient_idx ON push_notification_job ("recipientUserId","subscriptionId",status);
CREATE INDEX push_job_retention_idx ON push_notification_job ("processedAt",id) WHERE "processedAt" IS NOT NULL;
CREATE INDEX push_job_created_idx ON push_notification_job ("createdAt");

CREATE TABLE push_endpoint_rate_limit (
  "endpointFingerprint" text PRIMARY KEY CHECK ("endpointFingerprint" ~ '^[a-f0-9]{64}$'),
  "windowExpiresAt" timestamptz NOT NULL,
  "requestCount" integer NOT NULL CHECK ("requestCount">=0)
);
CREATE INDEX push_endpoint_rate_expiry_idx ON push_endpoint_rate_limit ("windowExpiresAt");

ALTER TABLE messaging_api_rate_limit DROP CONSTRAINT messaging_api_rate_limit_action_check;
ALTER TABLE messaging_api_rate_limit ADD CONSTRAINT messaging_api_rate_limit_action_check
CHECK (action IN ('browse','recipients','create','send','read','archive','unread','draft-access','sync','privacy-read','privacy-write','delivery','receipts','push-status','push-preferences','push-register','push-remove'));

CREATE FUNCTION messaging_cancel_push_jobs(schema_name text,subscription_ids uuid[]) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF schema_name IS NULL OR schema_name='' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notification scope.'; END IF;
  EXECUTE pg_catalog.format('UPDATE %I.push_notification_job SET status=''cancelled'',"leaseToken"=NULL,"leaseUntil"=NULL,"processedAt"=clock_timestamp(),"updatedAt"=clock_timestamp(),"failureCategory"=''cancelled'' WHERE "subscriptionId"=ANY($1) AND status IN (''pending'',''leased'')',schema_name) USING subscription_ids;
END;
$$;
CREATE FUNCTION messaging_push_preference_withdrawn() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE subscriptions uuid[];
BEGIN
  IF OLD."browserNotificationsEnabled" AND NOT NEW."browserNotificationsEnabled" THEN
    EXECUTE pg_catalog.format('WITH revoked AS (UPDATE %I.push_subscription SET "revokedAt"=clock_timestamp(),"updatedAt"=clock_timestamp(),generation=gen_random_uuid() WHERE "userId"=$1 AND "revokedAt" IS NULL RETURNING id) SELECT array_agg(id) FROM revoked',TG_TABLE_SCHEMA) INTO subscriptions USING NEW."userId";
    EXECUTE pg_catalog.format('SELECT %I.messaging_cancel_push_jobs($1,$2)',TG_TABLE_SCHEMA) USING TG_TABLE_SCHEMA,subscriptions;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_push_preference_withdrawn AFTER UPDATE OF "browserNotificationsEnabled" ON account_presence_preference
FOR EACH ROW EXECUTE FUNCTION messaging_push_preference_withdrawn();
