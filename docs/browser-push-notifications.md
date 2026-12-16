# Browser notifications

Browser notifications are an optional reminder for new messages. They are independent of message submission, unread counts, delivery/read receipts, online presence and typing. The account setting defaults to off. Existing messages are never backfilled into the push outbox when a device subscribes.

Only members with current trusted adult eligibility can enable notifications: adult students, verified adult tutors and adult parents/guardians with enabled messaging. Under-18 members, unknown ages, missing profiles, administrators, unverified tutors, restricted profiles and currently banned accounts cannot enable them. The API never accepts age, role or eligibility from the browser. Conversation delivery also requires the complete current messaging SEND arrangement; historical readability after a direct block does not authorise a notification. Eligible guardians can receive reminders for authorised supervised conversations; the child cannot subscribe.

## What appears on the device

The title is `TutorSeekers`. The body is exactly `You have a new message.` or `You have new messages.` No sender, participant, subject, message text, conversation identifier, email address or exact unread count is included. The encrypted push payload contains only:

```ts
{ version: 1, type: "message", notificationId, subscriptionGeneration, plural }
```

Both identifiers are opaque UUIDs. A retry retains its notification ID; a new batch gets another ID. The service worker validates the exact shape, requires its current local subscription generation and keeps at most 64 opaque deduplication IDs. Notification clicks open or focus the same-origin `/messages` page. Normal authentication and current messaging permissions still govern that page; a click never contains a conversation deep link or grants access.

The worker has no application fetch handler, private response cache or stored message content. Its IndexedDB record contains opaque device/owner/generation/revision tokens and the bounded deduplication set. It stores no account ID, session ID, subscription endpoint, native encryption key, draft, subject or message body. This record is separate from the memory-only messaging draft state.

## Permission and account ownership

Enabling requires an explicit action in the account controls and native browser permission. Page load, login, focus, visibility changes, a notification click and service-worker startup do not prompt. Native permission and the account preference are separate: granting browser permission alone does not enable the account setting or register a device. Disabling remains available when optional push configuration is missing.

Each registration belongs to the authenticated Better Auth user and the exact current session. The browser retains an opaque device ID across logout; the server never trusts it as account authority. A generation CAS protects replacements. Identical current-owner registration retries preserve the existing row and generation. Actual ownership, credentials or revocation changes rotate it. Same-endpoint handoff to another account additionally requires possession of the same native subscription keys. A fresh endpoint can replace the device only with the current generation and an explicitly enabled, current account preference.

Current-device removal is scoped to the current user, session, device and generation. A stale request from account A cannot remove account B's newer registration. The matched removal returns a replacement opaque tombstone; a status response exposes that tombstone only for a row owned by the current user and session. Foreign device existence is not disclosed. If session deletion already removed the row, a new authenticated registration may create a row after the new account's explicit opt-in.

Logout suspends in-memory ownership immediately, then awaits fenced IndexedDB clearing, native unsubscribe and matching server cleanup with a four-second bound before the authentication mutation. Session deletion independently cascades subscriptions and jobs. Session expiry, subscription expiry, account opt-out and current eligibility are checked again before transport; client cleanup is not the security boundary. Account-wide opt-out atomically rotates/revokes active registrations and cancels pending/leased jobs. A late registration with the old preference version cannot restore them. Presence/read-only preference changes preserve the push flag and do not change its registration generation.

An already-confirmed opaque owner may verify the actual native subscription once per newly authenticated document through an idempotent registration POST. An in-memory fingerprint skips unchanged later focus/online checks; route navigation adds no registration write. A different account is never registered automatically. A missing subscription, changed application-server key or revoked native permission requires an explicit device action rather than an automatic permission prompt.

## HTTP interface

All endpoints are under `/api/notifications/push`. They use current Better Auth sessions and optional paired `X-Messaging-Expected-User` / `X-Messaging-Expected-Session` account-switch hints. Private responses use `Cache-Control: no-store`, `Vary: Cookie` and `X-Content-Type-Options: nosniff`. Subscription endpoints and keys never appear in URL parameters.

| Method and path | Exact request | Result |
| --- | --- | --- |
| `GET /status` | Optional `X-Push-Device-Id` and `X-Push-Subscription-Generation` headers | Own effective status |
| `PATCH /preferences` | `{browserNotificationsEnabled, version}` | Own saved/effective status |
| `POST /subscriptions` | `{deviceId, expectedGeneration, version, subscription}` | Own registration status |
| `DELETE /subscriptions/current` | `{deviceId, generation}` | `{revoked:true,generation:UUID\|null}` |
| `DELETE /subscriptions` | `{version}` | Disabled account status |

Status has exactly `configured`, `eligible`, `browserNotificationsEnabled`, `version`, `deviceCount`, `currentDevice`, `registrationGeneration`, `vapidPublicKey` and `ownerToken`. `currentDevice` is either null or `{registrationId,generation}` for an active registration owned by the current session. `registrationGeneration` may contain that session's revoked tombstone and makes no active-registration claim. `ownerToken` is a domain-separated HMAC for local ownership, not an authentication credential. No endpoint or native key is returned.

Versions are canonical nonnegative signed-int64 decimal strings. The push preference shares the existing account privacy CAS version. A 409 requires a fresh status and an explicit retry; clients must not automatically overwrite a newer preference. Legacy privacy v1 and negotiated v2 responses remain exact and unchanged. Push changes preserve both presence/read values and the read-disclosure generation.

Mutations require an exact trusted Origin, same-origin request context and JSON content type. Exact-key runtime validation rejects identity/eligibility fields, malformed UUIDs, invalid key material and unknown fields. Bodies are limited to 8 KiB with a bounded body read. Fixed per-member minute buckets are 120 status, 30 preference, 20 registration and 60 removal requests; registration also uses a shared keyed-endpoint bucket of 20 per minute. Ten active session-valid devices are allowed per account. Generic error responses never include SQL, credentials or endpoint data.

## Endpoint and credential security

Native subscriptions must have canonical HTTPS vendor endpoints, valid uncompressed P-256 public keys and 16-byte authentication secrets. Expired subscriptions, custom ports, URL credentials, fragments, ambiguous/case-normalised inputs, unsupported hosts and private network URLs are rejected. Registration makes no outbound request or DNS lookup.

The production allowlist is limited to FCM (`fcm.googleapis.com` with `/fcm/send/` or `/wp/` paths), Mozilla (`updates.push.services.mozilla.com/wpush/v1/` or `/wpush/v2/`), Apple (`web.push.apple.com`) and Windows (`*.notify.windows.com/w/`). It is a reviewed code allowlist, not a user-configurable proxy URL. A newly introduced provider requires a reviewed update; unsupported providers remain unavailable.

Before dispatch, the transport resolves the allowed vendor, rejects every non-public answer, pins the selected public address to the actual TLS socket and preserves the original TLS hostname. Redirects are not followed. Provider response bodies are discarded and never logged. The maintained `web-push` library handles standards-based payload encryption and VAPID; application code does not implement that protocol itself.

Database credentials use AES-256-GCM with a fresh nonce and domain-separated storage key. The endpoint lookup is a keyed HMAC, rather than plaintext or an unkeyed endpoint hash. Neither endpoint nor native keys are stored in outbox rows, logs or public responses. The worker decrypts only after claiming work and rechecking current authority.

## Configuration

The feature is disabled unless `WEB_PUSH_ENABLED=true`. Missing or invalid optional configuration disables notifications independently; ordinary messaging, authentication and Socket.IO still work. The website does not require or read the processor's private VAPID key or subject.

| Variable | Website | Processor | Meaning |
| --- | --- | --- | --- |
| `WEB_PUSH_ENABLED` | Yes | Yes | Explicit feature switch; default disabled |
| `NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY` | Yes, runtime/public | Yes | Canonical uncompressed P-256 public key, served through authenticated status |
| `WEB_PUSH_VAPID_PRIVATE_KEY` | No | Secret | Matching VAPID private key |
| `WEB_PUSH_VAPID_SUBJECT` | No | Yes | Valid `mailto:` or HTTPS VAPID contact |
| `WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY` | Secret | Same secret | Canonical 32-byte base64url storage key |
| `WEB_PUSH_DATABASE_URL` | No | Optional secret | Dedicated restricted push database connection; otherwise existing `DATABASE_URL` |
| `WEB_PUSH_INITIAL_DELAY_SECONDS` | Yes | Yes | Matching scheduling policy; default 10 |
| `WEB_PUSH_CONSOLIDATION_SECONDS` | Yes | Yes | Matching fixed consolidation bound; default 30 |
| `WEB_PUSH_MINIMUM_INTERVAL_SECONDS` | Yes | Yes | Matching conversation interval; default 60 |
| `WEB_PUSH_MAX_AGE_SECONDS` | Yes | Yes | Matching original notification lifetime; default 3600 |
| `WEB_PUSH_CONCURRENCY` | No | Yes | Physical processing bound; default 4 |
| `WEB_PUSH_BATCH_SIZE` | No | Yes | Just-in-time claimed batch budget; default 20 |
| `WEB_PUSH_SWEEP_SECONDS` | No | Yes | Missed-wake-up periodic sweep; default 5 |

Generate the VAPID pair with the installed `web-push` package in a trusted operator shell. Generate the storage key with a cryptographically secure 32-byte source and encode it as unpadded base64url. Put secrets in the deployment secret manager, never in source control, browser bundles, diagnostics or screenshots. The public key is intentionally public and must match the processor's private key. No existing environment file is rewritten by the implementation.

Optional bounded settings are `WEB_PUSH_INITIAL_DELAY_SECONDS` (default 10, 1–300), `WEB_PUSH_CONSOLIDATION_SECONDS` (30, 1–300 and at least the initial delay), `WEB_PUSH_MINIMUM_INTERVAL_SECONDS` (60, 1–3600), `WEB_PUSH_MAX_AGE_SECONDS` (3600, 60–3600), `WEB_PUSH_CONCURRENCY` (4, 1–8), `WEB_PUSH_BATCH_SIZE` (20, 1–100) and `WEB_PUSH_SWEEP_SECONDS` (5, 1–60). Set the first four consistently on the website and processor because message enqueue and follow-up batch scheduling both use them. Concurrency, batch size and sweep interval configure the processor. These are operational bounds, not permission controls.

## Migration, roles and deployment

Apply the additive [015 migration](../db/migrations/015_browser_push_notifications.sql) before enabling the feature. It adds the default-false preference, encrypted subscriptions, the durable job mailbox and endpoint rate ledger; it does not backfill notifications or edit prior migrations. Its preference guard preserves legacy presence/read CAS behaviour, and a transactional withdrawal trigger revokes subscriptions and cancels pending/leased work.

The existing web writer needs access to the new subscription/rate tables, the push preference column and `EXECUTE` on `messaging_cancel_push_jobs(text,uuid[])`. Message creation also needs the job-table grants used by the enqueue statement. Functions run with invoker privileges and a fixed `pg_catalog` search path; there is no security-definer bypass. Existing deployments that revoked default function EXECUTE must grant this function explicitly.

The following processor privileges were exercised by a real `NOLOGIN NOINHERIT` role after revoking PUBLIC function EXECUTE in the isolated schema. Replace `app_schema` and `push_processor` with the existing application schema and dedicated role; the connection must use that trusted schema. Prefer a dedicated `WEB_PUSH_DATABASE_URL` so the authentication principal need not read encrypted subscriptions. If it is omitted, the separate push pool reuses `DATABASE_URL` and that principal needs the union of both grant sets; separate pools alone do not provide privilege isolation.

```sql
GRANT USAGE ON SCHEMA app_schema TO push_processor;
GRANT SELECT (id,role,banned,"banExpires")
  ON app_schema."user" TO push_processor;
GRANT SELECT (id,"userId","expiresAt")
  ON app_schema.session TO push_processor;
GRANT SELECT (id,status,"conversationType","createdByIdentityId")
  ON app_schema.conversation TO push_processor;
GRANT SELECT ("conversationId","identityId","participantType",status,"leftAt","lastReadSequence")
  ON app_schema.conversation_participant TO push_processor;
GRANT SELECT (id,"userId")
  ON app_schema.messaging_identity TO push_processor;
GRANT SELECT ("userId","ageCategory","tutorVerificationStatus","messagingStatus")
  ON app_schema.messaging_profile TO push_processor;
GRANT SELECT ("guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt")
  ON app_schema.guardian_student TO push_processor;
GRANT SELECT ("blockerIdentityId","blockedIdentityId")
  ON app_schema.user_block TO push_processor;
GRANT SELECT ("userId","browserNotificationsEnabled")
  ON app_schema.account_presence_preference TO push_processor;
GRANT SELECT ("conversationId",sequence,"senderIdentityId","createdAt")
  ON app_schema.message TO push_processor;
GRANT SELECT (id,"userId","sessionId","credentialsCiphertext",generation,
              "revokedAt","expiresAt","lastSuccessfulDeliveryAt","failureCount")
  ON app_schema.push_subscription TO push_processor;
GRANT UPDATE ("lastSuccessfulDeliveryAt","failureCount","revokedAt",generation), DELETE
  ON app_schema.push_subscription TO push_processor;
GRANT SELECT, UPDATE, DELETE
  ON app_schema.push_notification_job TO push_processor;
GRANT SELECT ("endpointFingerprint","windowExpiresAt"),
      UPDATE ("windowExpiresAt"), DELETE
  ON app_schema.push_endpoint_rate_limit TO push_processor;
```

The endpoint ledger's expiry-column UPDATE privilege is required by PostgreSQL for `FOR UPDATE SKIP LOCKED` during deletion; the processor does not update its request counter. No subscription/job INSERT, message body/subject/email/session-token SELECT, old presence/read preference SELECT, ordinary messaging writes or custom function EXECUTE is required by the processor. Job SELECT covers the metadata-only lease record used by `SELECT *` in the finish statement. The [restricted-role regression](../tests/integration/messaging-push-migration.test.ts) verifies the real store operations and explicit denials, including session expiry and subscription revocation.

## Deployment procedure

These are operator instructions; the implementation task does not change live Railway settings or deploy either service. Use the existing web and realtime services, one realtime replica, and the variable ownership table above. Database leases do not make Socket.IO polling affinity or distributed rooms ready for more replicas.

1. **Generate credentials privately.** Use a trusted operator environment with the locked dependencies installed. `web-push` 4 exports the ESM function `generateVAPIDKeys()`. The PowerShell example below captures a pair and a separate storage key in memory instead of printing them. Run it only in a private, unrecorded operator shell; transfer private values through your approved secret manager and never commit them.

   ```powershell
   $pushKeyMaterial = @'
   import { generateVAPIDKeys } from "web-push";
   import { randomBytes } from "node:crypto";
   process.stdout.write(JSON.stringify({
     ...generateVAPIDKeys(),
     storageKey: randomBytes(32).toString("base64url")
   }));
   '@ | node --input-type=module | ConvertFrom-Json
   ```

   The object has `publicKey`, `privateKey` and `storageKey` properties. Do not display the object or put its values into logs. Remove the shell variable after securely provisioning the values. The commands here are documentation, not credentials generated by this documentation change.
2. **Set the public key on web.** Configure `NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY` consistently for the Next.js build/deployment and web runtime. Unlike the existing build-inlined `NEXT_PUBLIC_REALTIME_URL`, the current push client receives this key through authenticated runtime `/status`; a client-bundle rebuild is not intrinsically required for this key alone. Keep `NEXT_PUBLIC_REALTIME_URL` set to the actual realtime HTTPS origin before `npm run build`.
3. **Set the private key on the processor.** Put the matching `WEB_PUSH_VAPID_PRIVATE_KEY` only on the existing realtime service. Do not copy it to the web service or prefix it with `NEXT_PUBLIC_`. The processor also needs the matching public key.
4. **Set the VAPID contact.** Configure `WEB_PUSH_VAPID_SUBJECT` only on realtime, using an operator-controlled `mailto:` address or HTTPS contact URL. It is contact information, not a session credential. The tracked example's `example.test` value is a placeholder, not a production contact.
5. **Stage the feature switch.** Keep `WEB_PUSH_ENABLED=false` on both services until migration, grants and releases are ready. Later enable it explicitly on both; each account still defaults off. If scheduling overrides are used, keep the initial delay, consolidation, minimum interval and maximum age consistent on web and processor. Concurrency/batch/sweep settings belong to the processor.
6. **Provision the storage secret.** Configure the same stable `WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY` on web runtime and processor. It must be a canonical unpadded base64url encoding of 32 random bytes. It is independent of VAPID and `BETTER_AUTH_SECRET`; never expose it in public build variables.
7. **Apply the migration.** With the authorised migration principal and intended database connection, run the existing `npm run db:migrate` to apply pending migrations through 015. Do not run `db:reset`, rewrite old migrations or backfill notification jobs. Keep the feature disabled during this schema/grant stage.
8. **Apply database grants.** Give the web writer its existing rights plus new subscription/rate/preference/job operations and cancellation-function EXECUTE. Give the dedicated processor only the exact tested metadata/notification grants above, preferably through private `WEB_PUSH_DATABASE_URL` targeting the same application database. Without that URL, the shared principal needs the union of grant sets; separate pools alone are not privilege isolation.
9. **Deploy the existing realtime process.** Use `npm run realtime:build` and `npm run realtime:start`; no new service, Redis, volume, socket or authentication mechanism is needed. Retain the existing exact web-origin allowlist, private listener connection where required, and one-replica transport constraints. Push has a separate pool capped at two connections and a bounded timer/claim/stop lifecycle.
10. **Deploy the website.** Use the existing `npm run build` and `npm start`, with its normal Better Auth/database settings and correct runtime public/storage keys. Keep processor private signing/contact/database settings out of the web environment. After both releases are compatible, set `WEB_PUSH_ENABLED=true` on each and restart/redeploy to load configuration. Missing/invalid optional configuration must leave normal messaging usable.
11. **Prepare to verify the service worker.** On an HTTPS test origin, sign in as an eligible designated adult. During explicit device enablement in the next step, use browser application tools to confirm the activated same-origin `/sw.js` with root `/` scope. Its update/cache headers must be present; it has no application fetch interceptor or private response cache. Page load or account opt-in alone must not prompt for permission.
12. **Verify registration.** Explicitly enable the account preference, choose **Enable notifications on this device**, and allow native permission. Confirm enabled status only after authenticated registration; reload and confirm the same device/generation remains active. Verify one-device removal preserves an independent profile. Use the minimal own-status API or aggregate authorised checks, without copying endpoints, native keys or session data into reports.
13. **Exercise delivery in a controlled environment.** Use the local suite below for real permission/worker/API behaviour with maintained-library encryption/VAPID, a controlled receiver and simulated CDP push arrivals. For separately authorised vendor testing, use a genuine native subscription on a designated device, send an authorised new message from another profile, and allow the default ten-second delay/five-second sweep plus provider/OS latency. Verify generic content and the fixed authenticated Messages destination. Controlled delivery is not evidence of external vendor or mobile OS delivery.
14. **Check independent readiness and queue progress.** `/health` is process health and `/ready` retains Socket.IO/auth/listener readiness. `/push/ready` returns 200 only for an operational enabled processor; disabled/unavailable push returns 503 there without failing ordinary `/ready`. Check aggregate `push_queue_snapshot` / `push_processing_cycle` logs for claims, pending age, acceptance/suppression, cleanup and progress. Provider acceptance does not prove OS display or human attention.
15. **Monitor failures safely.** Track aggregate rate-limit, temporary, configuration, invalid-subscription and database-failure categories. Respect 429 Retry-After and finite retry/expiry; 404/410 must revoke only the affected device. Configuration failures should pause delivery while preserving valid devices. Check keys, contact, grants, database connectivity and DNS/TLS without logging provider bodies, URLs, headers, native credentials or message content.
16. **Disable delivery safely.** Set `WEB_PUSH_ENABLED=false` on web and realtime and restart the processor process so claiming/timers stop and active requests are cancelled. Device/account opt-out provides narrower member-controlled withdrawal. Leave schema and unrelated settings intact. Already accepted or displayed external notifications cannot reliably be recalled.
17. **Roll back compatible binaries.** Disable push first, then restore the intended web/realtime binaries using the existing build/start procedures. Preserve migration 015, consent/version fields, encrypted rows and all ordinary messaging/private-read/receipt/recovery data. Do not reset accounts, remove old migrations or replay historical jobs. Resume only after compatible code/configuration and expiry cleanup are verified.
18. **Rotate credentials deliberately.** For VAPID, stage a matching new pair, update the runtime web public key and processor pair/contact, and use an explicit device renewal when the application-server key changes; never silently bind a different account. For storage-key rotation, retain the old key for a reviewed re-encryption/fingerprint migration, or disable/revoke/cancel and retire only the affected encrypted registrations before deploying the new key and requiring explicit re-enrolment. Revocation alone leaves old ciphertext rows, so a blind key swap cannot renew those rows. Preserve unrelated business data and confirm new generation/ownership fencing before resuming.

## Isolated local development

Use Node.js 24, locked dependencies, a supported installed browser and a **separate loopback PostgreSQL/PostGIS instance/database**. Preserve normal `.env`, application databases, containers and volumes. Do not use production/Railway credentials or public registration to manufacture trusted age/verification.

1. Privately configure an explicit local connection such as `postgresql://<local-user>:<URL-encoded-password>@127.0.0.1:<dedicated-port>/tutorseekers_messaging_development`. This is a pattern, not a usable credential. Set it as this shell's `DATABASE_URL` and `MESSAGING_SEED_DATABASE_URL`; never allow fallback to the normal application URL. Follow the [guarded fictional-account procedure](messaging.md#explicit-local-demonstration-accounts), including its secure password input, then run `npm ci`, `npm run db:migrate` and `npm run messaging:seed:local`. The fixture is explicit and idempotent; it does not run at startup.
2. Generate **non-production** VAPID/storage material using the private operator procedure. Use separate web and realtime shells so private VAPID/contact/processor-database settings are absent from the web process. In both, use the same isolated database, public/storage keys, feature flag and first four scheduling settings. Leave ordinary `.env` unchanged; explicit shell values take precedence.
3. In the web shell, set `BETTER_AUTH_URL=http://localhost:3000`, a dedicated local auth secret and `NEXT_PUBLIC_REALTIME_URL=http://127.0.0.1:3001`. Configure only web/shared push variables from the table. Use `npm run dev` for development, or `npm run build` followed by `npm start` to inspect a production build at the localhost origin.
4. In the realtime shell, use `REALTIME_PORT=3001`, `REALTIME_ALLOWED_ORIGINS=http://localhost:3000` and the processor/shared variables. Use `npm run realtime:dev`, or `npm run realtime:build` followed by `npm run realtime:start`. Keep any inherited `PORT` from overriding the local reservation. Verify `http://127.0.0.1:3001/health`, `/ready` and separately `/push/ready`. A disabled `/push/ready` must not prevent ordinary messaging.
5. Use independent browser profiles for the fictional adult student and verified tutor. Account **Browser notifications** opt-in must not prompt; the separate device button may request permission. For real vendor delivery the native browser needs actual provider enrollment and network access. Loopback support is browser-defined; iOS/iPadOS requires supported HTTPS Home Screen installation rather than an ordinary local tab.

For the **controlled automated suite**, stop the manually started application services first and reserve ports 3000/3001 exclusively. Privately provide `MESSAGING_TEST_DATABASE_URL` and `REALTIME_TEST_DATABASE_URL` for distinct, explicitly named loopback disposable databases `tutorseekers_messaging_test` and `tutorseekers_realtime_test`. Use a non-production shell with no Railway environment; never substitute the development/normal database. Supply dedicated test VAPID public/private/contact and storage values to the parent harness, with `WEB_PUSH_ENABLED=true` and default scheduling values. The harness removes processor-private settings from its website child and creates/drops only random owned schemas; its supported fictional users/sessions are created through the existing fixture.

```powershell
$env:MESSAGING_BROWSER_WEB_URL = 'http://localhost:3000'
$env:MESSAGING_BROWSER_REALTIME_URL = 'http://127.0.0.1:3001'
$env:NEXT_PUBLIC_REALTIME_URL = $env:MESSAGING_BROWSER_REALTIME_URL
# The dedicated test database URLs and test-only key material are supplied privately.
npm run build
npm run realtime:build
npm run messaging:test:push
```

The suite starts and cleans up its own web/realtime/controlled-processor fixtures; do not run `dev:all` or another server alongside it. It exercises actual native permission APIs, production worker registration/storage, real authenticated PostgreSQL APIs and maintained-library encryption/VAPID, while its document-side PushManager adapter and CDP arrivals remain explicitly simulated. It does not contact native vendor services. `npm run messaging:benchmark:push` has additional task-specific disposable-host/user/port guards documented in the [benchmark guide](messaging-push-benchmark.md); do not weaken those guards or use a normal database to reproduce measurements.

## Durable processing and limits

Only genuine committed new-message inserts enqueue eligible unread recipients; sender devices, duplicate idempotency replies and rolled-back transactions do not create reminders. Enqueue uses the same transaction as the message. One durable mailbox per subscription generation/conversation coalesces work. Claims use bounded batches and leases; a restart can recover durable work without persisting message bodies. Each attempt rechecks the current user, session, subscription generation, preference, unread cursor and canonical conversation permissions, including guardian verification and blocks.

Defaults delay the first attempt by 10 seconds, consolidate a burst within 30 seconds, maintain at least 60 seconds between accepted reminders for the same mailbox and expire work after one hour. Lease duration is 30 seconds and outbound requests have a 10-second total deadline. There are at most five attempts. Temporary failures and provider throttles receive bounded delayed retry; permanent 404/410 subscription failures revoke the device. A provider's accepted response is not proof of OS display or human attention. Network ambiguity can still produce duplicate delivery; opaque IDs and generation checks reduce duplicate display without promising exactly-once push.

A notification already accepted by a push service or displayed by the OS cannot reliably be recalled. Opt-out, logout, blocks and permission changes stop newly authorised dispatch; local generation checks and best-effort notification closure reduce stale display but cannot retract an external delivery that has already happened.

Cleanup uses bounded indexed batches. Completed/other terminal work is retained for seven days and failed work for fourteen days; revoked/old-expired registrations are retired after the cleanup grace. Expired endpoint quota rows are removed separately. Cleanup failure does not authorise expired work. Durable tables and explicit retention replace any in-memory-only reminder queue.

## Browser and platform limits

Push requires HTTPS in deployment (loopback development exceptions are browser-defined), service workers, Push API and native notification support. Support varies with browser, OS, policy settings, power management and private browsing. On iPhone/iPad, supported Web Push requires an installed Home Screen web app on a supported OS; an ordinary browser tab is not enough. The interface explains installation or unsupported/denied states without repeated prompts. A denied permission must be changed in browser/OS settings.

The OS and push provider may delay or suppress notifications even while PostgreSQL and transport are healthy. Closing the page is supported, but forced browser termination, disabled background activity and revoked OS permissions are outside application delivery guarantees. Browsers may change the native subscription; the worker clears the old active generation and requests controlled renewal rather than manufacturing a new authenticated subscription.

## Verification and further reading

Use only the guarded disposable local test fixtures; see the [fictional messaging setup](messaging.md), [benchmark provenance and limits](messaging-push-benchmark.md) and [main handover](ts-rt-012-handover.md) for the actual commands, browser evidence, measurements and cleanup records. No real vendor delivery, production database or deployment is needed for the controlled suite. Its document-side subscription adapter uses vendor-shaped endpoints and real P-256 test keys; the real production worker, payload encryption and VAPID code remain exercised against a controlled receiver.

Official references: [MDN PushSubscription](https://developer.mozilla.org/en-US/docs/Web/API/PushSubscription), [MDN PushManager.subscribe](https://developer.mozilla.org/en-US/docs/Web/API/PushManager/subscribe), [WebKit Web Push on iOS/iPadOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), [web-push library](https://github.com/web-push-libs/web-push) and the installed Next.js PWA/route-handler guides. Runtime behaviour and grant lists must be checked against the installed versions and the tests, rather than copied from generic examples.
