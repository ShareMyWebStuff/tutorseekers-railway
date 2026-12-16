# TS-RT-013 — Email notifications for unread messages

Implemented and verified from clean `main` at `8182454` on 16 December 2026. All **1,083 unit, 335 PostgreSQL and 131 browser test records passed**, with no failures, cancellations or skips in the final runs. Lint, all three type checks and both production builds passed. The task-only database container and anonymous volume were removed; normal resources remain intact. Changes are local and uncommitted.

## Implemented behavior

Eligible adults can explicitly enable **Email notifications** in Account → Notifications. Newly received messages create durable, content-free email intents in the same PostgreSQL transaction as the message. After the default 15-minute unread delay, the existing realtime process consolidates work across conversations and sends a generic branded HTML/plain-text email through Resend. Defaults allow at least 60 minutes between notifications and three per rolling 24 hours.

Email consent, browser push, optional public read receipts and presence are independent. The processor uses the private server read cursor, works while users are signed out or their browsers are closed, and never treats successful push as email suppression. Existing historical unread messages are not backfilled. Successfully covered messages cannot generate indefinite reminders; a later email requires new incoming work.

Reading before dispatch, disabling consent, loss of verification/access, account restrictions, blocks and safeguarding changes prevent eligible work from being sent. Re-enabling does not revive cancelled work. The complete current SEND policy is reused; roles alone do not establish adulthood or verification. Underage and unknown-age accounts cannot opt in. An authorised adult guardian may receive only their own notification within the existing supervised arrangement; no guardian address is inferred or substituted.

The email contains no message body, subject, sender/student name, photograph, attachment or lesson detail. Links use the trusted application origin and require normal authentication. Password and Google sign-in retain existing behavior while fixed allowlisted return tokens support Messages and notification settings. No authentication or inbox token is generated.

## Architecture and lifecycle

```mermaid
sequenceDiagram
    participant User as Recipient / Account settings
    participant Web as Next.js / Better Auth
    participant DB as PostgreSQL
    participant Worker as Existing realtime process / email pool
    participant Resend
    User->>Web: Explicit consent PATCH with current session, Origin and CAS version
    Web->>DB: Save independent email flag and generation
    Note over Web,DB: Sender inserts a newly authorised message
    Web->>DB: Message + eligible email intents in one transaction
    DB-->>Web: Commit; ordinary realtime signals continue
    loop Bounded independent background sweep
        Worker->>DB: Claim due recipient with SKIP LOCKED / short lease
        Worker->>DB: Recheck current account, SEND policy, private unread and quota
        alt No eligible work / withdrawn consent
            Worker->>DB: Cancel or suppress work with safe reason
        else Frequency window not available
            Worker->>DB: Defer without continually resetting initial delay
        else Eligible
            Worker->>DB: Freeze batch sources, address/request HMAC and stable UUID key
            Worker->>DB: Final authority and suppression check
            Worker->>Resend: Generic email, stable idempotency key, bounded request
            Note over Worker,Resend: No database transaction held during network request
            Resend-->>Worker: Acceptance identifier or classified failure
            Worker->>DB: Persist acceptance / finite retry / terminal failure
        end
    end
    Resend->>Web: Raw signed bounce/complaint webhook
    Web->>Web: Official SDK signature and timestamp verification
    Web->>DB: Idempotent identifier correlation and address-HMAC suppression
    User->>Web: Open protected Messages / Manage preferences link
    Web->>Web: Existing sign-in when needed; fixed return destination
    Web->>DB: Authorise current session and conversation access
```

The separate email outbox preserves channel-specific leases, frequency and suppression state while reusing the existing message transaction, permission policy, preference row and realtime service lifecycle. No new service, Redis, queue framework, socket, polling hook, public processing endpoint or synchronous email submission was introduced. The only new runtime SDK is locked `resend@6.45.0`.

## Database migration

Additive [016_unread_message_email_notifications.sql](../db/migrations/016_unread_message_email_notifications.sql) leaves migrations 001–015 unchanged, defaults every account to opt-out and creates no historical intents.

| Object | Purpose |
| --- | --- |
| Existing `account_presence_preference` | Independent email flag and generation; shared optimistic version changes only on actual preference changes |
| `email_notification_recipient` | One coordination row per recipient; current batch pointer and next available time |
| `email_notification_intent` | Unique recipient/source message, sequence, consent generation, due time, status and reason |
| `email_notification_batch` | Immutable source boundary, stable UUID idempotency key, address/request HMACs, lease, attempts, uncertainty, provider ID and acceptance time |
| `email_notification_suppression` | Keyed address fingerprint and safe suppression reason; independent of consent |
| `email_notification_webhook_event` | Verified event/provider identifiers and kind for durable deduplication and early-event correlation |

Account opt-out and email/verification changes transactionally cancel outstanding work. Account deletion cascades email state. Queue rows contain no copies of message bodies, subjects or raw recipient addresses. Indexes and bounded claims/maintenance avoid unbounded application queries.

The processor claims recipients with PostgreSQL row locks and active-batch uniqueness. A batch captures at most 500 intents. Its oldest still-unread eligible source gates the due time; reading that source cannot cause a younger message to be sent early. Frequency-deferred unattempted batches can absorb arrivals before their first physical attempt. Arrivals after preparation remain pending and cannot be marked covered by an earlier result.

See [tested restricted grants](message-email-notifications.md#database-permissions). The actual narrow-role integration test denies message-body/name/token reads, unrelated writes and broad function execution. The email worker needs authoritative account email access; give these privileges only to its separate optional pool principal.

## Reliability and boundaries

Production scheduling, leases, frequency and expiry use PostgreSQL time. Controlled-clock injection is restricted to explicit programmatic test construction; there is no environment or HTTP bypass.

The default worker uses a separate two-connection pool, concurrency two, 50-recipient cycle budget, five-second sweep, 45-second lease and ten-second request deadline. Claims are made in concurrency-sized waves. Startup, hung database/provider waits and shutdown are bounded. Email readiness is independent at `/email/ready`; ordinary `/ready` and messaging remain available when optional email configuration is missing.

The stable provider key is `ts-rt-013/<batch UUID>`. Address and exact rendered request HMACs prevent a retry from changing that key's payload. Default retry bases are 1, 5, 15, 60 and 360 minutes with jitter and Retry-After. Default attempts are six, configurable up to ten. Configuration failures pause safely, temporary failures retry finitely and permanent failures stop.

Resend [retains idempotency keys for 24 hours](https://resend.com/docs/dashboard/emails/idempotency-keys). Automatic retries stop within 23 hours of first preparation. Unknown acceptance reserves frequency capacity conservatively; a timeout does not prove non-delivery. Known late positive receipts from any retained prepared attempt may record acceptance and correlate verified events, but cannot revive cancelled sources or steal current ownership. Older negative results cannot clear a newer attempt's uncertainty. Provider-ID transaction locks cover the webhook-before-acceptance-commit race.

Exactly-once external delivery and inbox placement are not promised. A provider may accept before cancellation becomes observable; consent cannot recall an already started request. Do not replay unknown/expired batches with fresh keys. Successful provider acceptance never changes TutorSeekers Delivered/Read evidence or private read cursors.

Terminal intents, batches and verified events have bounded 500-row maintenance after 90 days; suppression remains until an authorised review. Aggregate monitoring is capped at 10,000 and reports the cap explicitly. Logs expose safe categories/counts, never message content, addresses, keys or raw webhook/provider payloads.

## Files created and modified

| Area | Created | Modified |
| --- | --- | --- |
| Database | `db/migrations/016_unread_message_email_notifications.sql` | None of 001–015 |
| Browser-safe contracts | `shared/email-notifications.ts`, `shared/auth-return.ts` | — |
| Server implementation | `shared/server/email-{config,outbox,processor,provider,template,webhook}.ts` | `src/lib/messaging/repository.ts` |
| Web boundary | `src/lib/email-notifications/{api,api-runtime,client,repository,webhook-api}.ts`; `src/app/api/notifications/email/{preferences,webhook}/route.ts` | `src/app/messages/page.tsx`, `src/app/account/{page,account-controls}.tsx` |
| Settings | `src/components/email/notification-settings.tsx` | `src/components/push/notification-settings.tsx` |
| Realtime host | `realtime/src/email/runtime.ts` | `realtime/src/{config,server}.ts` |
| Configuration | — | `.env.example`, `package.json`, `package-lock.json`, `tsconfig.messaging.json` |
| Units | `tests/email-notification-{config,processor,webhook-api}.test.ts`; `tests/messaging-email-{auth-return,client,preferences,provider,ui}.test.ts`; `tests/realtime-email-runtime.test.ts`; capture helper `tests/email-notification-test-provider.ts` | `tests/auth.test.ts` |
| Integration/browser | `tests/integration/messaging-email-{migration,outbox}.test.ts`; `tests/browser/messaging-email-browser.test.ts` | `tests/browser/messaging-browser-fixture.ts`; narrowly scoped native launch setting in `tests/browser/native-visibility-browser.ts` |
| Documentation | This handover and [operator guide](message-email-notifications.md) | `README.md`, `docs/messaging.md`, `docs/realtime.md` |

Ignored diagnostic logs, manifests, capture fixtures and task-resource helpers are under `dist/ts-rt-013/`; they are local verification artifacts, not production configuration.

## Environment and deployment

The [complete configuration table](message-email-notifications.md#configuration-and-service-ownership) gives defaults, bounds and exact ownership.

- **Web and worker:** `EMAIL_NOTIFICATIONS_ENABLED`, `EMAIL_NOTIFICATION_DELAY_MINUTES`, `EMAIL_NOTIFICATION_MIN_INTERVAL_MINUTES`, `EMAIL_NOTIFICATION_MAX_PER_24_HOURS` and the existing trusted `BETTER_AUTH_URL`.
- **Worker only:** `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM`, independent stable `EMAIL_NOTIFICATION_ADDRESS_HASH_KEY`, optional restricted `EMAIL_NOTIFICATION_DATABASE_URL`, `EMAIL_NOTIFICATION_BATCH_SIZE`, `EMAIL_NOTIFICATION_MAX_ATTEMPTS`, `EMAIL_NOTIFICATION_CONCURRENCY`.
- **Web only:** `RESEND_WEBHOOK_SECRET`. Sending credentials are not needed to verify signed webhooks. No email secret uses a `NEXT_PUBLIC_` name.

Production sending requires HTTPS and Resend. Local `EMAIL_PROVIDER=log` captures redacted work without a real send or successful-delivery quota; production rejects that provider. Missing optional configuration disables email without breaking ordinary messaging.

**External configuration remains an operator task.** Create a controlled Resend sending domain/subdomain; publish exactly its dashboard-provided DKIM/SPF/return-path MX records; review DMARC with the mail operator; verify the domain; keep open and click tracking disabled; issue a domain-restricted sending key and matching From mailbox. Configure an HTTPS `/api/notifications/email/webhook` endpoint for `email.bounced` and `email.complained`, storing its signing secret on web only. The [operator guide](message-email-notifications.md#sending-domain-and-credentials) links the provider documentation.

For Railway, apply the additive migration through the established migration/release procedure, apply the narrowly tested worker grants, set web/worker variables consistently, build each existing service, and keep the flag false until configuration is reviewed:

```sh
npm ci
npm run db:migrate
npm run build
npm run realtime:build
# Existing web service:
npm run start
# Existing persistent realtime service; also hosts optional email processing:
npm run realtime:start
```

The commands above describe deployment preparation; no production migration, Resend setup or deployment was performed during implementation. Configure normal Railway health/readiness as before; monitor `/email/ready` separately. To stop future processing, turn the feature flag off on both services; to withdraw one account's consent and cancel pending work, use its authenticated settings switch. Do not drop tables or replay historical work.

## Executed validation

All real database checks used a disposable, loopback-only PostgreSQL/PostGIS container on port 64860, explicit fictional test credentials and separate messaging/realtime test databases. Automated mail used log/capture/fake adapters; no real Resend send was made. Existing normal databases, containers and environment files were preserved.

| Exact repository command | Result | Command wall time |
| --- | --- | --- |
| `npm test` | **1,083/1,083 passed**, zero failures/skips/cancellations | 40.698 s |
| `npm run lint` | Passed, zero warnings | 46.691 s |
| `npm run messaging:typecheck` | Passed | 34.397 s |
| `npm run realtime:typecheck` | Passed | 26.212 s |
| `npm run realtime:client:typecheck` | Passed | 24.665 s |
| `npm run messaging:test:db` | **268/268 passed** | 61.914 s |
| `npm run realtime:test:db` | **67/67 passed** | 31.007 s |
| `npm run build` | Passed; build `B9NldFpenvPWIr6a9IkLT` | 14.759 s |
| `npm run realtime:build` | Passed | 2.621 s |

Native test-reporter durations: units 40.148 s, messaging PostgreSQL 61.552 s and realtime PostgreSQL 30.641 s. These commands used Node's native spec reporter; browser runs below use native TAP. The 335 PostgreSQL records include all 42 email migration/outbox cases. The new email units add 90 cases to the clean baseline of 993. After adding the seventh browser case, its scoped lint and client type check also passed. A production client-artifact scan found all five private test values absent across 29 files (1,348,116 bytes).

After the isolated native test-launch correction, these exact scoped commands passed without diagnostics:

```sh
node node_modules/eslint/bin/eslint.js tests/browser/native-visibility-browser.ts
node node_modules/typescript/bin/tsc -p tsconfig.realtime-client.json --pretty false
```

Browser commands use the installed native browser against the production Next.js build, real HTTP/session flows and disposable PostgreSQL. Exact unfocused commands and native results are preserved with before/after full source/config/test and compiled-runtime hashes. The two-account fixture uses separate isolated browser contexts with real Better Auth sessions; permission authority is not simulated.

| Exact browser command | Records | Final result |
| --- | --- | --- |
| `node --import tsx --test --test-reporter=tap tests/browser/messaging-email-browser.test.ts` | 7 | **7/7 passed**, 82.080 s native / 82.161 s command |
| `node --import tsx --test --test-reporter=tap tests/browser/messaging-push-browser.test.ts` | 17 | **17/17 passed**, 236.176 s native / 236.257 s command |
| `node --import tsx --test --test-reporter=tap tests/browser/realtime-browser.test.ts` | 17 | **17/17 passed**, 53.780 s native / 53.861 s command |
| `node --import tsx --test --test-reporter=tap tests/browser/messaging-browser.test.ts` | 20 | **20/20 passed**, 89.855 s native / 89.938 s command |
| `node --import tsx --test --test-reporter=tap tests/browser/messaging-live-browser.test.ts` | 54 | **54/54 passed**, 544.073 s native / 544.162 s command |
| `node --import tsx --test --test-reporter=tap tests/browser/messaging-receipts-browser.test.ts` | 16 | **16/16 passed**, 484.186 s native / 484.271 s command |

Browser coverage includes keyboard operation at mobile/desktop widths, independent settings, real two-context CAS conflict and foreign-actor guards, unverified/minor restrictions, actual HTTP insert → durable intent → closed-recipient-tab capture, absence of historical/private message data and unchanged read/receipt evidence, plus actual password sign-in return to Messages/settings and malicious-return fallback.

### Failures found and resolved during development

Earlier failed runs are retained as diagnostics and are not counted as final passes.

- A database status constraint initially omitted finite temporary/rate/configuration terminal reasons. The additive schema constraint was corrected.
- A simulated database outage did not actually cover every completion attempt; the fixture was corrected to test a sustained outage and lease recovery. Another processor fake expired before its first allowed retry; its virtual expiry was corrected.
- Review found conservative reservations incorrectly delaying a proven non-send, stale positive acceptance accounting and quota/clock/correlation edge cases. Prepared-attempt fencing, late-positive audit, preserved older uncertainty, provider-ID correlation locking and PostgreSQL-clock tests now pass in the complete database suite.
- The narrow-role test established that webhook retention row locking needs `UPDATE(createdAt)`; broad event mutation remains denied.
- The initial Next.js build rejected a redundant route `runtime` export under this installed version's Cache Components. After reading the installed migration guide, the unnecessary export was removed; the final production build passed.
- The first full push browser regression failed during native browser initialization, before its application scenario. Separate passive probes reproduced GPU sandbox access denial, an unusable GPU process, Edge target crashes, abnormal WebSocket closure and native exit `0x80000003`. Three documented Windows relaunch/profiler switches did not help. Matching Playwright's ordinary owned-test-browser launch with `--no-sandbox` passed three sequential startup probes in 1.240/1.086/1.264 seconds. Only that test-helper launch setting and its comment were changed; timeout, native visibility, focus handling, application authorization and assertions remain unchanged. All six selected browser suites passed on the newly frozen test-helper source. This corrects the managed Windows fixture launch; no general Edge/GPU root-cause fix is claimed.
- The first full live run on that candidate recorded 52 passes and two failed native records: one guardian draft caret-continuity child and its parent. The unrelated selected draft retained its exact text and focus, but its selection moved from `7..22` to the 61-character body end. Relevant draft/caret code and the test are unchanged by this ticket; the fixture disables the email worker and the failing trigger does not insert a message. No direct email-feature cause was identified. Three passive exact-scenario replays passed while observing value/range writes and permission responses, without repairing selection, adding waits or altering assertions. The cause remains **unconfirmed**; the failed run and sanitized probe are retained separately. The complete unchanged live rerun passed all 54 native records; no caret fix or flakiness diagnosis is claimed.

## Manual verification

Use a separate authorised local development database and fictional accounts, following [isolated local setup](message-email-notifications.md#isolated-local-development) and the existing [guarded seed procedure](messaging.md#explicit-local-demonstration-accounts). Do not point seed or test commands at a normal/production database.

1. Start the existing web and realtime services with the feature enabled, `EMAIL_PROVIDER=log`, a private local-only HMAC key and matching scheduling values. Keep real sending credentials absent.
2. Sign in as an eligible verified adult recipient and enable Email notifications. Confirm Browser notifications and Send read receipts remain independent. Sign in as an authorised sender in a separate profile.
3. Send a new message and leave it unread. For manual checks, use the documented supported configurable delay; automated tests advance an injected clock rather than sleeping 15 minutes. Confirm one redacted capture after eligibility, including when the recipient signs out or closes the browser.
4. Read a new message on another device before it becomes due; confirm no later capture. Repeat with consent disabled, revoked eligibility and an applicable block.
5. Send several messages across authorised conversations before the deadline; confirm one consolidated capture and unchanged initial due time. Confirm notified old sources do not repeat, while new sources defer under hourly/rolling limits.
6. Follow View messages and Manage preferences while signed out; sign in normally and confirm the fixed destination. Confirm an arbitrary return URL falls back to the normal dashboard.
7. Disable consent and confirm pending/leased sources cancel. Re-enable and confirm cancelled/historical work does not revive. Check saving/errors and keyboard switch access.
8. Inspect only bounded safe queue metadata and counts using the [monitoring commands](message-email-notifications.md#monitoring-and-terminal-inspection). Never print customer addresses, source content, secrets or raw webhook payloads.

Live external deliverability, DNS, inbox placement and the appearance in actual mail clients require a separately authorised deployment smoke test; none was performed here.

## Limitations and configuration still required

- Existing product messages are immutable; no conversation mute, deletion or withdrawal API exists. Defensive missing-source behavior was tested only in an isolated fixture; future supported workflows must join the same eligibility boundary.
- Existing trusted age/verification policy remains conservative. This ticket does not add a verification-email flow or automatically mark accounts verified.
- The generic HTML/text template has responsive and accessible structure, but no external email client/device compatibility certification is claimed.
- Address HMAC keys must remain stable. Rotation and suppression review require an explicit operator procedure; suppression is not automatically purged or silently reset.
- Resend DNS/domain/key/webhook/tracking setup, restricted production grants, matching Railway configuration and production smoke testing remain outstanding operator configuration.
- Provider acceptance is not proof of inbox delivery or product message Delivered/Read. Network ambiguity can defer notifications conservatively; exactly-once external delivery is bounded by provider retention.
- The isolated full-live caret-continuity failure described above was not reproduced in three instrumented replays. Its cause remains unconfirmed; no claim that this underlying continuity issue was fixed is made.
- No production database/environment mutation, real provider email, deployment, commit, push or subsequent ticket was performed.

## Final evidence and resource disposition

Independent artifact reconciliation passed: 1,083 native-spec unit records, 268 messaging plus 67 realtime PostgreSQL records, and six complete unfocused native-TAP browser suites totaling 131. Every final browser suite has matching before/after source verification and zero residual fixture schemas, database connections, public application tables, temporary roles, application listeners and native profiles.

Final web build: `B9NldFpenvPWIr6a9IkLT`. Final manifest SHA-256: `16015af1115de96e3a70004b3de88f0e59b3368d1f4f436d4e2bcec6223ca161` across 424 source/config/test files and 63 compiled realtime files. The final source membership, production source, build and compiled runtime match the original globally checked candidate; only the documented native test launch helper changed. Its scoped ESLint and client TypeScript checks passed in 5.363 and 7.533 seconds. The initial email pass, failed push run, failed live run and native/guardian diagnostic probes are preserved and excluded from final totals.

The exact task-only container `tutorseekers-rt013-a48158f9` and its anonymous volume are absent. Ports 3000, 3001 and 64860 are free; all four original normal containers retain their original IDs and remain running, and the cached PostGIS image remains present. No database operation followed teardown.

Local evidence: `dist/ts-rt-013/final-validation-summary.json`, six `final-*/tap.txt` and `result.json` records, `runtime-final-manifest.json`, `final-resource-cleanup-report.json`, retained `diagnostics-before-native-launch-fix/`, `diagnostics-live-caret-first/final-live/` and `guardian-caret-probe-v1.json`. These artifacts contain the exact executed commands, native durations and independent source/cleanup checks. No benchmark or external deliverability certification is claimed.

