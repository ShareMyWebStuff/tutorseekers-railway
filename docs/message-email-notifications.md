# Message email notifications

These are operator instructions. Implementation and automated tests do not create a Resend account, edit DNS, configure Railway or send real email. The notification channel uses its own provider adapter; the existing Better Auth email/password and Google authentication behavior is unchanged.

## Architecture and notification lifecycle

Email notifications default off for every account. They are independent of browser permission, browser push consent, online presence and public read sharing. Signing out or closing all browser tabs does not cancel eligible server-owned work. A successful push does not count as reading a message or suppress an otherwise eligible email.

Only a genuinely new authorised message insert creates email intent, in the same existing PostgreSQL transaction as the message. A rollback leaves neither message nor email work. An idempotent message-submission return does not create another intent. Enabling the feature or opting in later does not scan or backfill historical unread messages.

The existing persistent realtime process owns an independent email processor and a separate pool capped at **two connections**. It does not open another browser socket or require Redis, a commercial queue or an additional Railway service. A five-second sweep finds due work independently of web requests and PostgreSQL wake-up delivery. Startup performs an initial sweep; shutdown stops claiming, aborts active work, clears its timer and closes the dedicated pool. Interrupted leases remain recoverable.

```mermaid
sequenceDiagram
    participant Sender as Authorised sender
    participant Web as Existing message API
    participant DB as PostgreSQL
    participant Worker as Existing realtime process: email lane
    participant Provider as Resend or controlled capture
    participant Recipient as Recipient on any device
    Sender->>Web: Submit a new message
    Web->>DB: Authorise, insert message and eligible email intent
    Web->>DB: COMMIT ordinary message transaction
    Recipient->>DB: Optional private read or email opt-out
    Worker->>DB: Sweep due recipients; claim bounded lease
    Worker->>DB: Recheck unread, verified address, consent and full SEND policy
    alt Read, opted out, suppressed or no longer authorised
        Worker->>DB: Cancel or suppress current work
    else Eligible and frequency permits
        Worker->>DB: Bind immutable batch, request fingerprint and quota reservation
        Worker->>DB: Final current-authority check
        Worker->>Provider: Generic HTML/text with stable idempotency key
        Provider-->>Worker: Acceptance ID or safe failure category
        Worker->>DB: Finish matching attempt; preserve later arrivals
        Provider->>Web: Signed permanent-bounce or complaint event
        Web->>DB: Dedupe event; correlate opaque provider ID; suppress address HMAC
    end
    Note over Web,Provider: No message body, sender or conversation details enter the email
    Note over DB,Recipient: Email acceptance and clicks never establish message Delivered or Read
```

## Database migration and ownership

Apply additive [migration 016](../db/migrations/016_unread_message_email_notifications.sql). Migrations 001–015 remain unchanged. Existing account rows gain default-false `emailNotificationsEnabled` and an email-specific generation. The existing optimistic preference `version` advances for an actual email preference change; presence, push and read flags retain their values. The read-receipt generation changes only with its own consent. Legacy privacy and browser-push DTOs are unchanged.

| Table | Durable purpose |
| --- | --- |
| `email_notification_recipient` | One coordinator per recipient, next due time and current batch pointer; idle rows remain bounded to one per account |
| `email_notification_intent` | Unique recipient/source-message work, conversation/sequence metadata, original due time, generation, batch membership and coverage/cancellation state |
| `email_notification_batch` | Recipient-level lease, immutable batch UUID/idempotency identity, finite attempts, keyed address/request fingerprints, provider receipt, conservative frequency reservation and terminal audit |
| `email_notification_suppression` | Permanent-bounce/complaint suppression keyed by an address HMAC, separate from account consent |
| `email_notification_webhook_event` | Minimal verified event identifier, provider message identifier, kind and receipt time; unmatched early events can correlate later |

These tables contain no copies of email addresses, message bodies, subjects, names, session credentials or raw webhook payloads. The worker reads the current verified email address from authoritative account data only for a permitted dispatch. Current business metadata and private unread positions remain in their existing tables.

An account opt-out transaction rotates the email generation and cancels its pending/leased batches and pending/processing intents. Opting in again cannot revive those rows. Email address or verification changes also cancel outstanding work. The current email and verification status are checked again before transport. A delayed event for a former address acts on that stored address fingerprint, not on the account's new address.

## Eligibility, consolidation and frequency

Recipients must be trusted eligible adults with enabled messaging and a verified email address. This includes eligible adult students, verified adult tutors and authorised adult guardians. Under-18, unknown-age, administrator-only, suspended/restricted and otherwise ineligible profiles cannot opt in. Guardians are notified only as their own currently authorised conversation participants; the application never infers or substitutes a guardian address.

Enqueue and dispatch use the canonical complete **SEND** arrangement, including current participants, account/profile restrictions, direct blocks and supervised relationships. Historical READ permission alone is insufficient. The private `lastReadSequence` decides unread eligibility even when public read receipts are off. Reading on another device before dispatch prevents the pending notification. Sender-owned messages are excluded.

The current product has no conversation-mute operation or message withdrawal/deletion operation; existing message and participant immutability guards remain intact. This ticket does not add those capabilities. A future supported mute or withdrawal workflow must join the same eligibility boundary before it can be used with notifications.

The first still-eligible unread message fixes the default **15-minute** due time. Later arrivals do not repeatedly postpone it. When that oldest eligible message is due, one recipient batch can consolidate up to **500 pending source intents** across conversations, including newer arrivals already present when the batch is claimed. If the older message was read, a later unread message retains its own due time. Larger backlogs continue through bounded batches and the same frequency limits.

Batch membership is fixed before the external call. New messages arriving during delivery remain pending for another batch and are never marked covered by the earlier result. Successful coverage prevents reminders for the same previously notified messages; another notification requires uncovered, newly eligible incoming work. Deferred work is reauthorised when its next permitted time arrives.

Defaults permit at least **60 minutes** between recipient notifications and at most **three in a rolling 24 hours**. Known provider acceptances count. Unknown acceptances also reserve capacity conservatively, because a timeout does not prove that the provider rejected a request. Each attempt advances its reservation through the attempt's bounded request window. A definite current rejection can restore the prior reservation, while preserving any older unresolved acceptance. This may defer mail conservatively after an ambiguous failure.

## Processing and delivery guarantees

The default cycle budget is **50 recipients**, physical concurrency **two**, lease **45 seconds** and request deadline **ten seconds**. Claims occur in concurrency-sized waves so waiting work does not consume a lease before dispatch. Recipient-level row locks and active-batch uniqueness coordinate multiple processors; an unexpired owner is respected even on the final attempt. No database transaction remains open while waiting for Resend.

Production scheduling, leases, frequency windows and expiry use PostgreSQL time. An explicit programmatic clock dependency exists only for isolated fixtures; no environment setting or public endpoint turns it on. Tests advance that controlled clock without waiting for the real 15-minute email delay.

The batch UUID becomes `ts-rt-013/<batch UUID>`, retained across retries and lease recovery. Keyed fingerprints bind the destination and rendered request. An address or request/configuration mismatch cancels or fails the old batch rather than reusing its key with different content. At most ten prepared attempt tokens are retained. A late positive receipt from an older prepared attempt can be correlated for audit and suppression, but cannot revive intents, alter the replacement lease or clear another batch's ownership. An old negative result cannot clear a newer attempt's uncertainty.

Verified webhook persistence and acceptance completion serialize correlation by provider identifier using a transaction advisory lock. This handles the event-before-receipt race without trusting the event's recipient fields. Suppression is checked by fingerprint during preparation and final authority checks; it does not change user preferences or depend on synchronous cross-recipient cancellation.

`GET /email/ready` is separate from ordinary `/ready`: it reports 200 only when the enabled email processor is operational, otherwise 503 with a minimal disabled/unavailable state. A missing optional provider/key/configuration or an email fault must not fail unrelated Socket.IO readiness. `/health` remains process health. Email claims can coordinate across worker replicas; this does not remove the existing Socket.IO deployment's affinity/room-sharing constraints.

## Configuration and service ownership

Email settings are server runtime configuration. None uses `NEXT_PUBLIC_`. The browser receives only its minimal own preference DTO and configured delay. Use the tracked [.env example](../.env.example) as a variable-name reference; do not put production values into source control.

| Variable | Web application | Existing realtime worker | Default and validation |
| --- | --- | --- | --- |
| `EMAIL_NOTIFICATIONS_ENABLED` | Yes | Yes | `false`; only explicit `true` enables the channel |
| `EMAIL_NOTIFICATION_DELAY_MINUTES` | Yes | Yes | 15; integer 1–10080 |
| `EMAIL_NOTIFICATION_MIN_INTERVAL_MINUTES` | Yes | Yes | 60; integer 1–1440 |
| `EMAIL_NOTIFICATION_MAX_PER_24_HOURS` | Yes | Yes | 3; integer 1–100 |
| `BETTER_AUTH_URL` | Existing setting | Yes, email links | Trusted absolute origin; production sending requires HTTPS, without credentials/path/query/fragment |
| `EMAIL_PROVIDER` | No | Yes | `log` locally; production requires `resend` |
| `RESEND_API_KEY` | No | Secret | Required only for Resend sending |
| `EMAIL_FROM` | No | Yes | One sender mailbox, optionally a display name; use the verified sending domain |
| `EMAIL_NOTIFICATION_ADDRESS_HASH_KEY` | No | Stable secret | Independent 32-byte canonical unpadded base64url key; required for enabled processing |
| `EMAIL_NOTIFICATION_DATABASE_URL` | No | Optional secret | Restricted connection to the same application database; otherwise `DATABASE_URL` |
| `EMAIL_NOTIFICATION_BATCH_SIZE` | No | Yes | 50; integer 1–100 |
| `EMAIL_NOTIFICATION_MAX_ATTEMPTS` | No | Yes | 6; integer 1–10 |
| `EMAIL_NOTIFICATION_CONCURRENCY` | No | Yes | 2; integer 1–4 |
| `RESEND_WEBHOOK_SECRET` | Secret | No | Webhook endpoint signing secret; unrelated to the sending API key |

Set the flag, three scheduling values and trusted application origin consistently on web and worker. The worker requires its normal realtime database/origin configuration in addition to the mail settings. Its optional dedicated database URL may use different connection credentials/hosts for the same application database; conflicting database-name overrides are rejected. It needs no Better Auth or Google secret.

Invalid optional configuration disables email independently. In production, `EMAIL_PROVIDER=log` is unavailable and is never silently treated as real delivery. Local capture records are terminal `captured` work, not `sent`, and do not consume successful-delivery quota. Disabling delivery remains distinct from an account's saved consent; missing configuration does not grant permission or reset unrelated preferences.

## Preference API and authenticated destinations

Account → Notifications contains the accessible **Email notifications** switch, with saving/error feedback and configured-delay wording. It is independent of Browser notifications and Send read receipts. The following endpoint accepts no identity, eligibility or address fields:

| Method/path | Request | Own response |
| --- | --- | --- |
| `GET /api/notifications/email/preferences` | No query or body fields | `{configured,eligible,emailVerified,emailNotificationsEnabled,version,delayMinutes}` |
| `PATCH /api/notifications/email/preferences` | Exactly `{emailNotificationsEnabled:boolean,version:string}` | Same minimal own DTO after saving |

The decimal version is the shared nonnegative signed-int64 preference CAS value. A 409 requires refreshing current state before an explicit retry. Mutations require the current Better Auth session, exact trusted Origin, JSON content type, strict input of at most 1,024 bytes with a five-second body deadline, and current session checks. The API uses private no-store responses and separate limits of 120 status reads and 30 writes per minute. Optional paired expected-user/session headers fence old-account requests. A GET never changes consent. Only an eligible account with a currently verified address can enable; disabling remains available when optional email configuration is unavailable.

The email's View messages link is the fixed same-origin `/messages`. Signed-out visits use the existing sign-in page with the allowlisted `returnTo=messages` token, then return to Messages after successful authentication. Manage preferences uses `/account?returnTo=notifications#notifications-heading`, returning to the Notifications heading. Unrecognised return destinations fall back safely; arbitrary URLs and conversation identifiers are never accepted. No authentication token or magic inbox link is generated.

This ticket adds no verification-email flow and does not mark ordinary users verified. An unverified account cannot enable email notifications. Existing independently verified account data, not a browser-supplied claim, is required.

## Sending domain and credentials

1. In the intended Resend team, add a domain or dedicated transactional subdomain that your organisation controls. Enable its sending capability and choose the appropriate region. The application does not hardcode a production domain or sender.
2. Copy the exact DNS records displayed for that domain and region into the authoritative DNS provider. Verify the displayed DKIM and SPF records, including the sending/return-path MX record where requested. Preserve unrelated mail records. Record names, priorities and provider-specific trailing dots must match the dashboard; do not copy records from another domain. Wait for Resend to report sending verification complete. See [domain verification](https://resend.com/docs/dashboard/domains/introduction).
3. Review the domain's DMARC policy with the operator responsible for existing mail. DMARC complements SPF/DKIM; it is not automatically configured by Resend. Follow the [provider's deliverability guidance](https://resend.com/guides/email/deliverability/why-emails-go-to-spam) rather than publishing a second conflicting policy.
4. Keep **open tracking and click tracking disabled** for the notification sending domain. The application template contains no tracking pixel or recipient-specific tracking URL, but provider-domain settings can add them after submission. Resend documents both as disabled by default; verify the actual domain rather than assuming its current state. See [domain tracking controls](https://resend.com/blog/introducing-custom-tracking-domain).
5. Create a sending API key restricted to the intended sending domain where available. Store it as `RESEND_API_KEY` only on the background processor service. Set `EMAIL_FROM` to an address on that verified domain. Never use a personal/customer address or a Resend example/testing sender for production.
6. Keep the channel disabled with `EMAIL_NOTIFICATIONS_ENABLED=false` until schema, worker, grants, trusted application URL and webhook configuration are ready. Do not change `BETTER_AUTH_SECRET` or authentication provider settings to enable email notifications.

The worker uses the official `resend` 6.45.0 SDK against the fixed Resend API origin. The adapter ignores the SDK's ambient `RESEND_BASE_URL` override and refuses `RESEND_DEBUG=true`, because debug responses can contain personal information. Missing notification configuration must leave ordinary authentication and messaging operational. The worker supplies a bounded abort signal; both a held final-authority check and the provider wait release on cancellation. A logging failure cannot discard a known provider acceptance identifier.

## Webhook configuration

Create an HTTPS webhook at `/api/notifications/email/webhook` on the intended web application and select `email.bounced` and `email.complained`. Store the endpoint's signing secret as `RESEND_WEBHOOK_SECRET` only on the web service. The SDK verifies signatures locally; the web service does not need the sending API key to authenticate these events.

The endpoint accepts JSON POST requests only. It rejects other methods with 405, other media types with 415, invalid signatures with 401, malformed UTF-8 with 400, declared or actual bodies above 64 KiB with 413, and an incomplete body after two seconds with 408. A persistence outage returns a generic 503 so the provider can retry; responses and logs do not echo the event or database error. Verified ignored events and harmless duplicate identifiers return 200.

Verification must use the **unchanged raw request body** and the `svix-id`, `svix-timestamp` and `svix-signature` headers through the official SDK. Parsing JSON and serialising it again invalidates the signature. Invalid, missing or expired signatures must not change preferences or suppression data. See [signature verification](https://resend.com/docs/webhooks/verify-webhooks-requests).

The notification handler correlates verified events to its own provider message identifier. An event's recipient array, sender, subject or arbitrary metadata is never account authority and must not be copied into application logs. Duplicate webhook identifiers must be harmless. Keep verified unmatched events long enough to correlate a later successful idempotent retry after an acceptance/database-write interruption.

Only a permanent bounce and a spam complaint create address suppression. Temporary bounce information does not disable the user's preference. Suppression belongs to the sending address binding, so a delayed event for an old address must not suppress the account's new verified address. The provider documents [bounce classifications](https://resend.com/docs/webhooks/emails/bounced) and [complaints](https://resend.com/docs/webhooks/emails/complained).

## Retry and duplicate-delivery limits

Persist a distinct notification batch identifier before contacting Resend, use it as the provider idempotency key, and retain it through lease recovery and retries. The destination, sender and rendered request must remain compatible with that key. A different payload with an old key is a configuration conflict, not permission to make another untracked send.

Resend retains idempotency keys for **24 hours** and requires the same payload. A same-key request still in flight can return a retryable conflict. Provider acceptance does not establish inbox delivery, user attention, or TutorSeekers message Delivered/Read state. Keep the application's retry lifetime within the provider retention window; an ambiguous request retried after that window can create another email. See [provider idempotency behavior](https://resend.com/docs/dashboard/emails/idempotency-keys).

The implementation stops automatic attempts within **23 hours of the first prepared attempt**. Default retry bases are one minute, five minutes, 15 minutes, one hour and six hours, with bounded jitter and provider Retry-After applied. HTTP 429 and temporary network/5xx failures retry finitely. Configuration/authentication errors pause claiming and preserve uncertainty instead of suppressing every valid address. Permanent failures stop; verified hard bounces/complaints suppress the affected address.

Aborting a client wait does not recall work already accepted or still processing at the provider. Exactly-once external delivery is not promised. Do not manually requeue expired/unknown historical batches with a new UUID or replay them after the provider's retention window. Inspect terminal metadata and reconcile privately with the provider before an authorised operational decision.

The application's per-recipient hourly and rolling 24-hour limits are separate from provider/team quotas. Respect provider `Retry-After` and classify configuration, rate-limit, temporary and permanent failures without logging raw errors. Resend's free-plan daily quota uses a UTC calendar day, whereas this feature's recipient allowance is a rolling window. See [provider limits and response headers](https://resend.com/docs/api-reference/rate-limit).

## Safe verification

Use the local log/capture provider or an injected fake provider for automated checks. Logging records aggregate categories and counts, not addresses, credentials, notification bodies, links containing identifiers or webhook payloads. A local captured request is not successful real email delivery and must not be silently accepted as such in production.

A separately authorised deployment smoke test needs two designated, eligible accounts and a verified sending domain. Confirm the recipient explicitly opts in, an unread incoming message becomes due, and reading it before dispatch prevents submission. Check only generic email content, the protected Messages destination and the authenticated preference link. Avoid customer accounts. Inspect the provider dashboard privately; do not copy addresses or raw event details into the application report.

Provider submission, delivery to a receiving mail server, inbox placement, email-client layout and a person's attention are distinct observations. Automated adapter/template/signature tests certify their controlled boundaries; they do not certify external deliverability or every email client.

The focused adapter/template/signature command is:

```sh
node --import tsx --test --test-reporter=tap tests/messaging-email-provider.test.ts
```

These cases exercise the actual SDK with a controlled fetch boundary, never Resend's live network. Signature tests use the SDK's real verifier with fresh signed fictional events, including stale/future timestamps, tampered raw bodies, invalid signatures, permanent/temporary bounces and complaints. Template tests verify fixed absolute destinations, generic content, accessible markup, first-party logo and responsive structure. Separate HTTP and PostgreSQL tests cover bounded raw-body handling, event deduplication, stored-address correlation and suppression. The [TS-RT-013 handover](ts-rt-013-handover.md) records actual final commands, counts, failures and verification boundaries.

## Isolated local development

Use Node.js 24, locked dependencies and an explicitly configured separate loopback PostgreSQL/PostGIS development database. Keep ordinary environment files, databases and containers intact. Use dedicated fictional accounts and no Resend sending key. Existing shell variables take precedence over `.env` loaded by repository scripts.

1. Privately set `DATABASE_URL` and `MESSAGING_SEED_DATABASE_URL` to the approved `tutorseekers_messaging_development` database on its dedicated loopback port. Follow the [guarded fictional-account procedure](messaging.md#explicit-local-demonstration-accounts), including private `MESSAGING_SEED_PASSWORD` input. Then run:

   ```sh
   npm ci
   npm run db:migrate
   npm run messaging:seed:local
   ```

2. Generate a **local-only** address HMAC key in a private operator shell, capturing rather than printing it:

   ```powershell
   $emailAddressHashKey = @'
   import { randomBytes } from 'node:crypto';
   process.stdout.write(randomBytes(32).toString('base64url'));
   '@ | node --input-type=module
   $env:EMAIL_NOTIFICATION_ADDRESS_HASH_KEY = $emailAddressHashKey
   ```

   Keep this key stable for that local schema across worker restarts. Share it only with worker shells that intentionally use the same isolated state. The web process and webhook do not need it. The command is documentation; it was not run to generate production credentials.
3. In separate web/realtime shells, set `EMAIL_NOTIFICATIONS_ENABLED=true`, the same delay/interval/rolling-limit values and `BETTER_AUTH_URL=http://localhost:3000`. In the worker shell use `NODE_ENV=development`, `EMAIL_PROVIDER=log`, the isolated database and HMAC key. Leave Resend secrets unset. The log provider exposes only a captured aggregate, never an address or a fake real-delivery success.
4. Start web with `npm run dev`. Start realtime with `npm run realtime:dev`, `REALTIME_PORT=3001` and `REALTIME_ALLOWED_ORIGINS=http://localhost:3000`; remove an unintended inherited `PORT` override. For web production-preview testing, use `npm run build` followed by `npm start`; email preference configuration can use loopback, but a production email worker still refuses the log provider.
5. Verify process `/health`, normal `/ready` and separate `/email/ready` at `http://127.0.0.1:3001`. With disabled or invalid mail configuration, `/email/ready` may return 503 while ordinary messaging remains usable.
6. The ordinary local account seed does not establish verified-email ownership. Use existing verified designated accounts for a manual smoke test, or the guarded automated browser fixture below, which marks only its fictional actors verified inside its disposable schema. Do not mark real accounts verified merely to bypass eligibility.

For automated browser testing, stop manually started application services and reserve ports 3000/3001 exclusively. Supply explicit guarded `MESSAGING_TEST_DATABASE_URL` and `REALTIME_TEST_DATABASE_URL` connections to the named loopback disposable test databases, with no Railway/production environment. Set `EMAIL_NOTIFICATIONS_ENABLED=true` and default scheduling values. No Resend key is needed. The fixture starts the production web/realtime services, creates genuine fictional sessions and injects a controlled mail provider and clock through factory dependencies.

```powershell
$env:MESSAGING_BROWSER_WEB_URL = 'http://localhost:3000'
$env:MESSAGING_BROWSER_REALTIME_URL = 'http://127.0.0.1:3001'
$env:NEXT_PUBLIC_REALTIME_URL = $env:MESSAGING_BROWSER_REALTIME_URL
# Dedicated test database URLs and local-only secrets are supplied privately.
npm run build
npm run realtime:build
npm run messaging:test:email
```

Relevant repository validation commands are `npm test`, `npm run lint`, `npm run messaging:typecheck`, `npm run realtime:typecheck`, `npm run realtime:client:typecheck`, `npm run messaging:test:db` and `npm run realtime:test:db`. Provider and webhook HTTP tests can also run directly:

```sh
node --import tsx --test --test-reporter=tap tests/messaging-email-provider.test.ts tests/email-notification-webhook-api.test.ts
```

Do not run another development server or `dev:all` alongside a browser suite that owns those ports. Final executed checks and external-configuration limits belong to the handover rather than assumptions made from these example commands.

## Database permissions

The following grants were exercised by a real restricted `NOLOGIN NOINHERIT` role in the isolated migration test, after custom-schema PUBLIC function EXECUTE had been revoked. Replace `app_schema` and `email_worker` with the intended schema/principal and configure the connection's trusted search path. A deployed login/password is provisioned privately; the test role does not itself define production credentials. Do not copy a broad `GRANT ALL` to ordinary application data.

```sql
GRANT USAGE ON SCHEMA app_schema TO email_worker;
GRANT SELECT (id,email,"emailVerified",role,banned,"banExpires")
  ON app_schema."user" TO email_worker;
GRANT SELECT (id,status,"conversationType","createdByIdentityId")
  ON app_schema.conversation TO email_worker;
GRANT SELECT ("conversationId","identityId","participantType",status,"leftAt","lastReadSequence")
  ON app_schema.conversation_participant TO email_worker;
GRANT SELECT (id,"userId") ON app_schema.messaging_identity TO email_worker;
GRANT SELECT ("userId","ageCategory","tutorVerificationStatus","messagingStatus")
  ON app_schema.messaging_profile TO email_worker;
GRANT SELECT ("guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt")
  ON app_schema.guardian_student TO email_worker;
GRANT SELECT ("blockerIdentityId","blockedIdentityId")
  ON app_schema.user_block TO email_worker;
GRANT SELECT (id,"conversationId",sequence,"senderIdentityId","createdAt")
  ON app_schema.message TO email_worker;
GRANT SELECT ("userId","emailNotificationsEnabled","emailNotificationGeneration")
  ON app_schema.account_presence_preference TO email_worker;

GRANT SELECT,UPDATE ON app_schema.email_notification_recipient TO email_worker;
GRANT SELECT,UPDATE,DELETE ON app_schema.email_notification_intent TO email_worker;
GRANT SELECT,INSERT,UPDATE,DELETE ON app_schema.email_notification_batch TO email_worker;
GRANT SELECT,INSERT,UPDATE ON app_schema.email_notification_suppression TO email_worker;
GRANT SELECT,INSERT,DELETE ON app_schema.email_notification_webhook_event TO email_worker;
GRANT UPDATE ("createdAt") ON app_schema.email_notification_webhook_event TO email_worker;
```

The event timestamp UPDATE privilege is required by PostgreSQL for cleanup's `FOR UPDATE SKIP LOCKED` row lock; the processor does not rewrite event identity/kind. The regression explicitly denies message bodies, conversation subjects, account names, session tokens, old presence/read/push preference columns, ordinary messaging writes, recipient/intent INSERT, suppression DELETE and webhook-kind UPDATE. The exact source is the [restricted-role migration test](../tests/integration/messaging-email-migration.test.ts).

The web writer needs its existing authentication/messaging rights plus enqueue, preference/cancellation and verified-webhook persistence rights for the new channel. If function EXECUTE has been hardened, explicitly grant the web writer `EXECUTE` on `messaging_cancel_email_notifications(text,text,text)` for the email preference/address triggers; the worker does not need it. Retain the current authentication principal and use `EMAIL_NOTIFICATION_DATABASE_URL` for a genuinely restricted email principal. If omitted, the separate email pool uses the existing `DATABASE_URL` principal and therefore has that principal's wider rights; pool separation alone is not privilege isolation.

## Railway deployment and readiness

1. Keep email disabled on web and realtime. Preserve existing Better Auth, Google, Socket.IO and push configuration. Check that PostgreSQL connection capacity accommodates the additional pool of at most two connections per email-enabled replica.
2. Apply pending additive migrations through 016 with the authorised migration principal using `npm run db:migrate`. Never use `db:reset` on an existing application database. Apply the exact worker metadata/channel grants and the web writer's new enqueue/cancellation/webhook rights before enablement.
3. Provision the stable independent address HMAC key only on realtime. Configure its dedicated database URL, if used, for the same application database. Put Resend's verified-domain sender and sending key only on realtime; put the webhook secret only on web. Use the same trusted HTTPS `BETTER_AUTH_URL`, flag and three scheduling settings on both services. Keep credentials out of build-public variables and reports.
4. Complete sending-domain DNS verification and keep provider open/click tracking off. Configure the signed webhook URL and its two required event types. Confirm the deployment can receive signed HTTPS requests without disabling verification.
5. Build and release the existing realtime service with `npm run realtime:build` and `npm run realtime:start`. Release web with `npm run build` and `npm start`. No additional service is required. Retain the existing exact realtime origin allowlist and replica/room-delivery deployment constraints.
6. With compatible code/schema/grants in place, set `EMAIL_NOTIFICATIONS_ENABLED=true` on both services and restart/redeploy them to load settings. Production sending must use `EMAIL_PROVIDER=resend`; absence of usable mail configuration leaves the optional lane disabled.
7. Check `/health` and ordinary `/ready`, then independent `/email/ready`, aggregate queue progress and classified errors. Verify own preferences using the actual account UI, then a separately authorised designated-device/provider smoke test. A healthy ordinary `/ready` alone does not certify email delivery.
8. Monitor reservations, finite retries, cancellations, backlog age and verified provider failures. A captured local result, provider acceptance, provider delivery and actual inbox presentation remain different observations.

## Monitoring and terminal inspection

Use aggregate `email_queue_snapshot`, `email_processing_cycle`, `email_provider_result`, `email_notification_captured`, `email_database_unavailable` and `email_configuration_unavailable` categories. Counters cover claims, consolidation, acceptances, captures, read/preference cancellation, suppression, frequency deferral, retries/failures, processing duration and concurrency. Queue statistics are capped at 10,000 rather than an unbounded full backlog count; use cap indicators where supplied and treat a saturated capped counter as a lower bound. Oldest pending age uses the due-time index.

Use bounded read-only metadata inspection under an authorised operator connection. For example, the following returns no email address, fingerprint, body, subject, authentication token or raw error payload:

```sql
SELECT id,status,"attemptCount","failureCategory","availableAt",
       "completedAt","sentAt","acceptanceUncertain"
FROM email_notification_batch
WHERE "completedAt" IS NOT NULL
ORDER BY "completedAt" DESC,id DESC
LIMIT 50;

SELECT "nextAvailableAt",count(*) AS coordinators
FROM (
  SELECT "nextAvailableAt"
  FROM email_notification_recipient
  WHERE "nextAvailableAt" IS NOT NULL
  ORDER BY "nextAvailableAt","userId"
  LIMIT 50
) bounded
GROUP BY "nextAvailableAt"
ORDER BY "nextAvailableAt";
```

`captured` is a dry run, `sentAt` records known provider acceptance, and an uncertain reservation is not proof of inbox delivery. Review finite terminal failures without resetting their UUID or covered-message membership. Do not log addresses, API/signature secrets, mail content or provider response bodies while investigating.

## Retention, disabling and credential rotation

Maintenance deletes at most **500 rows per table per pass** from terminal intents/batches and verified webhook events older than **90 days**. It retains active work, suppression rows and idle per-recipient coordinators. This exceeds the rolling-quota/idempotency windows, so ordinary retention does not reset those protections. Source messages, private reads, receipts, recovery and consent data are not cleanup targets. Account deletion still removes its account-owned state through existing foreign keys.

Address suppression remains until an authorised review and suppression-preserving operational action; the application has no unauthenticated unsuppress endpoint. Permanent bounce/complaint HMACs are not automatically aged out or reset by opt-in, email preference changes or worker restarts.

To disable the channel, set `EMAIL_NOTIFICATIONS_ENABLED=false` on both services and restart the realtime process. The processor stops claiming and aborts local waits. Account opt-out is the narrower member-controlled option and atomically cancels outstanding work. Previously accepted provider work cannot reliably be recalled. Roll back compatible web/realtime binaries after disabling the channel, retaining additive schema and all ordinary messaging/privacy data; never backfill or replay historical batches as a rollback step.

Rotate a Resend sending key privately in the intended provider account, update the worker and restart it using the normal release procedure. Preserve stored batch identities and do not use a provider/account migration to bypass ambiguous old requests. Rotate a webhook secret using the provider's signing-secret procedure, updating the web service and verifying the resulting signature flow; never temporarily accept unsigned requests.

**Keep `EMAIL_NOTIFICATION_ADDRESS_HASH_KEY` stable.** A blind replacement breaks existing suppression lookups and pending request fingerprints, potentially allowing a bounced/complained address again. The current codec has one key and does not provide seamless hot rotation. An authorised migration must retain access to the old fingerprints/key, for example through reviewed versioned dual-key lookup and migration support before switching writes. Some suppressed old addresses are no longer present in current accounts, so they cannot simply be re-hashed from current account data. Do not delete suppression rows, reset preferences or require re-enrolment as a shortcut.

## Manual two-account verification

Use two designated eligible accounts and independent browser profiles on the intended controlled environment. For local checks keep the log/capture provider; external sending requires separate authorisation and a verified domain.

1. Confirm the recipient's email is already verified and email consent defaults off. Opt in using the accessible switch. Confirm Browser notifications and Send read receipts are unchanged; reload and check persistence. Repeat in another device/profile and confirm the same account state.
2. Send a new authorised message from the other account. Sign the recipient out or close its tabs. After the configured delay, inspect one generic captured request/provider submission. Additional unread messages/conversations should consolidate without resetting the oldest due time.
3. Repeat with a fresh message, then read it on another device before processing. Confirm no pending email submission. Keep public read sharing off to verify the private unread cursor remains authoritative.
4. After a completed batch, leave old messages unread and confirm they do not produce perpetual reminders. Use the controlled acceptance fixture, or a separately authorised real submission, to verify that a fresh message is deferred by the minimum interval/rolling allowance. The local log provider is only captured work and cannot establish real-success quota behavior.
5. Disable email consent with pending work. Confirm generation cancellation and no revival after re-enabling. Test direct API rejection for another user's fields or a stale account/session, using only the controlled fixtures.
6. Queue work, then block the counterpart or revoke supervised guardian access. Confirm no prohibited email. Verify ineligible/unverified members cannot enable through either UI or API. A guardian must use its own existing authorised participant relationship.
7. Open View messages while signed out and complete the existing password/Google flow; confirm the return to Messages and normal permissions. Open Manage preferences and confirm the Notifications heading. Neither link grants conversation access or performs a preference mutation through GET.
8. Use controlled provider tests for timeouts, 429, permanent failures, acceptance/write interruption, old-attempt receipts, lease recovery and signed bounce/complaint replays. Inspect only aggregate/terminal metadata. Verify a changed account email is rechecked and an old-address event does not suppress the new address.

Browser-driven fixtures use actual authentication, settings and PostgreSQL, with a controlled mail provider and clock. Fake-provider capture, Node HTML parsing and browser screenshots do not certify Resend DNS, external delivery, inbox placement, every email client or a person's attention. Final evidence and any diagnostic limitations are recorded in the handover.
