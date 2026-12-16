# TS-RT-012 — Browser push notifications for new messages

Implemented and verified from clean `main` at `bb81fd5` on 16 December 2026. All 993 unit, 293 PostgreSQL and 220 required browser test records passed, including three consecutive complete push runs. Lint, all three type checks, both production builds, nine controlled benchmark workloads and nine reviewed screenshots are complete. Disposable task-resource cleanup passed. Changes remain local and uncommitted; no production database, normal environment, deployment, push or TS-RT-013 work was performed.

## 1. Executive summary

Eligible adults can opt in to generic browser notifications independently of presence and read sharing. Account consent, native browser permission and current-device registration are separate. PostgreSQL owns encrypted session-bound subscriptions and durable notification mailboxes. The existing persistent realtime process runs a separate bounded processor and database pool. Provider acceptance never establishes Delivered or Read.

## 2. Architecture overview

Only a new authorised message insert can enqueue work, inside its existing transaction. No external request occurs before commit. The processor sweeps PostgreSQL independently of Socket.IO, claims short leases, revalidates current SEND permission and private unread state, and uses maintained Web Push encryption/VAPID before an allowlisted, DNS-pinned HTTPS request. Ordinary recovery, unread, receipts, typing and presence keep their existing owners.

```mermaid
sequenceDiagram
    participant UI as Account Notifications
    participant Browser as Native browser
    participant API as Authenticated push API
    participant DB as PostgreSQL
    UI->>API: Explicit account opt-in with privacy CAS
    API->>DB: Preserve other flags; commit consent
    UI->>Browser: Explicit device action; request permission
    Browser-->>UI: Native permission and PushManager subscription
    UI->>API: Subscription, device ID, expected generation
    API->>DB: Current session/adult eligibility; encrypt and bind
    API-->>UI: Minimal confirmed device and opaque generation
```

## 3. Browser compatibility matrix

Capability detection uses secure context, Notifications, service workers and PushManager. Supported desktop Chrome/Edge/Firefox and Safari remain subject to browser and OS policy. iOS/iPadOS 16.4+ requires a Home Screen web app and direct user action; installation is optional for ordinary messaging. Localhost is supported for development. This task's actual browser evidence and simulated delivery boundaries are recorded in section 24; it does not certify every OS or mobile device. See the [platform guide](browser-push-notifications.md#browser-and-platform-limits).

| Browser/platform | Availability requirements | Evidence in this task |
| --- | --- | --- |
| Desktop Microsoft Edge on Windows | Secure context and all required native APIs; browser permission | Actual installed Edge production-build automation, native worker and API-visible notifications; controlled provisioning/arrival |
| Desktop Chrome and Firefox | Same capability/permission checks; an allowed native provider endpoint | Standards-based support path; not separately run |
| Desktop Safari on a supporting macOS release | Native Web Push capability and permission | Support path documented; not separately run |
| Android browsers with Web Push | Required APIs, permission and browser/OS background policy | Guidance and capability checks; physical-device delivery not run |
| iOS/iPadOS 16.4+ supporting Safari web apps | Home Screen installation and direct user action | Installation guidance; physical-device delivery not run |
| Missing APIs, insecure context or denied permission | Notifications unavailable; settings explain the state | Unsupported/denied branches verified; ordinary messaging remains usable |

Mobile-width screenshots use desktop Edge and demonstrate layout only. Closing tabs was verified with the browser still running; a fully stopped browser or OS can behave differently.

## 4. Subscription registration lifecycle

Registration uses a same-origin root-scoped worker, `userVisibleOnly`, the configured public VAPID key, strict native endpoint/key validation and an authenticated actor. Repeated identical registration preserves the row and generation. A distinct browser profile is an independent device; tabs share one native registration. Native state is reconciled without requesting permission automatically. A generation tombstone allows safe explicit renewal while fencing stale responses.

## 5. Account and device preference model

`browserNotificationsEnabled` defaults false. Its changes share the existing optimistic privacy version without changing presence or read consent/generations. Existing privacy v1/v2 DTOs remain exact. Enabling the account does not register the browser. Device removal preserves unrelated registrations; account-wide disable revokes all generations and cancels pending work transactionally.

## 6. Database migration details

Additive `015_browser_push_notifications.sql` leaves 001–014 unchanged and performs no historical backfill. It extends the existing preference guard and adds `push_subscription`, `push_notification_job` and a fingerprint-only endpoint rate ledger. Credentials use authenticated encryption; application rows contain no message body, subject, sender name or raw notification content. Clean/populated upgrade and narrowly restricted processor tests are recorded below.

## 7. Notification outbox design

Each subscription generation/conversation has one monotonic mailbox. A newly inserted message creates or advances applicable work; idempotent submission returns without a second enqueue. Sequence bounds preserve unread gaps, and an immutable claimed boundary separates arrivals during dispatch. Opaque notification IDs are stable for retries and rotate for a new batch. Subscription/session deletion cascades only its notification work.

```mermaid
sequenceDiagram
    participant Web as Existing message transaction
    participant DB as PostgreSQL
    participant Worker as Existing realtime process: push lane
    participant Provider as Browser push provider
    Web->>DB: Authorise; insert message; enqueue eligible intent
    Web->>DB: Existing recovery and notifications; COMMIT
    Worker->>DB: Claim bounded ready jobs with SKIP LOCKED
    Worker->>DB: Current session, consent, unread and SEND policy
    Worker->>Provider: Encrypted generic payload after commit
    Provider-->>Worker: Provider acceptance or failure category
    Worker->>DB: Finish only matching current lease token
    Note over DB,Provider: Acceptance changes no message receipt or private read cursor
```

## 8. Processing leases and concurrency

Default batch size is 20 and concurrency four. Claims are made just in time in concurrency-sized waves, rather than letting queued jobs consume their leases. Each lease lasts 30 seconds; the complete attempt has a ten-second cancellation bound. Expired leases are recoverable, and an old token cannot complete a newer claim. A separate two-connection pool prevents notification database/provider waits from consuming Socket.IO's query pool. Shutdown stops claiming, aborts outstanding requests and leaves interrupted leases recoverable.

## 9. Notification consolidation

The default initial delay is ten seconds, consolidation window 30 seconds and minimum interval 60 seconds per subscription generation/conversation. Devices remain independent. Burst scheduling has a fixed maximum deadline so continuous messages cannot postpone work indefinitely. Existing private read positions suppress already-read work without requiring public presence/read sharing. A generic opaque browser tag replaces applicable notifications without exposing conversation IDs or unread totals.

```mermaid
sequenceDiagram
    participant Messages as New committed messages
    participant DB as One device/conversation mailbox
    participant Worker as Push processor
    Messages->>DB: First incoming message: fixed initial batch
    Messages->>DB: Further burst: advance last sequence
    Note over DB: Coalesce within bounded window; never postpone indefinitely
    Worker->>DB: Claim through current sequence
    Messages->>DB: Concurrent arrival retained for next batch
    Worker->>DB: Finish claimed batch; preserve later work
```

## 10. Retry and expiry rules

Work has a one-hour original maximum age and at most five attempts. HTTP 429 respects Retry-After plus bounded exponential backoff/jitter; network and 5xx failures retry within the original deadline. HTTP 404/410 revoke only the affected subscription. Configuration/authentication failures pause the processor and preserve valid devices. Other permanent failures stop the batch. Provider TTL is bounded by remaining validity. Completed work retains seven days and failed work fourteen days, using indexed bounded cleanup.

```mermaid
sequenceDiagram
    participant Worker as Processor
    participant Provider as Controlled/provider transport
    participant DB as PostgreSQL
    Worker->>Provider: Bounded encrypted attempt
    Provider-->>Worker: 429 or temporary failure
    Worker->>DB: Match lease; persist Retry-After/backoff
    Note over DB: Original expiry retained; finite attempt budget
    Worker->>DB: Later claim with fresh permission check
    Worker->>Provider: Retry only if still eligible and useful
    Provider-->>Worker: Acceptance
    Worker->>DB: Complete matching lease; no Delivered/Read change
```

## 11. Privacy and safeguarding controls

Only currently eligible adult students, verified tutors and adult guardians may register. Unknown age, under-18, restricted/suspended and administrator-only accounts are denied. A guardian receives work only as an authorised current participant. Both enqueue and dispatch use the canonical complete SEND arrangement, including guardian verification, blocks and current account/profile state. Preserved historical READ access does not authorise new push.

```mermaid
sequenceDiagram
    participant DB as PostgreSQL
    participant Worker as Push processor
    participant Guardian as Guardian browser
    DB->>DB: Commit supervised message and eligible guardian intent
    DB->>DB: Guardian authorisation revoked before dispatch
    Worker->>DB: Revalidate current complete SEND arrangement
    DB-->>Worker: Not authorised
    Worker->>DB: Suppress current notification work
    Note over Worker,Guardian: No provider request; private history remains governed separately
```

## 12. Subscription endpoint validation

Registration accepts documented browser vendor HTTPS endpoints on port 443 with strict bounded URLs and canonical valid encryption keys. Arbitrary hosts, credentials, local/private/reserved addresses and unsupported paths are rejected. The transport resolves with a deadline, rejects any unsafe DNS answer, pins the actual TLS socket to a validated address, preserves the vendor hostname and follows no redirect. Test-only sender injection is a programmatic factory dependency; there is no production bypass endpoint or arbitrary-destination environment variable.

## 13. Credential protection

Endpoint and native keys are AES-256-GCM encrypted using a dedicated stable server-only storage secret. A domain-separated keyed fingerprint supports uniqueness without exposing endpoints. VAPID encryption/signing uses `web-push` 4.0.0; IP classification uses `ipaddr.js` 2.3.0. No custom Web Push cryptography is introduced. Private signing credentials belong only to the processor. Logs and artifacts contain aggregate categories rather than endpoints, native secrets, raw sessions, provider bodies or message content.

## 14. Logout and account-switch protection

Native session deletion independently removes its subscriptions/work; expiry is revalidated before dispatch. The client clears opaque worker ownership and applicable displayed notifications before credential changes, with bounded independent cleanup tasks. Old responses and old controller disposal cannot clear or install a new account's owner. Ordinary route/document disposal preserves valid closed-tab notifications. An accepted or already displayed generic notification cannot always be recalled.

```mermaid
sequenceDiagram
    participant A as Old account controller
    participant SW as Same-origin service worker
    participant API as Authenticated API
    participant B as New account controller
    A->>SW: Fence and clear only expected opaque owner
    A->>API: Revoke current device; sign out session
    API->>API: Invalidate old generation/session ownership
    B->>SW: Establish new local revision after explicit registration
    A-->>SW: Delayed old install/clear
    SW-->>A: Reject obsolete expected revision/generation
```

## 15. Service worker behaviour

The self-contained root worker has no fetch interceptor or private cache. IndexedDB stores only opaque device/revision/ownership/generation metadata and a bounded 64-ID deduplication set. Payloads have exactly version/type/opaque notification ID/subscription generation/plurality. Wording and brand icons are local constants. Unsupported versions, fields, generations or owners are ignored safely. Push work uses `waitUntil`; renewal reconciliation never requests native permission automatically.

```mermaid
sequenceDiagram
    participant Person as Notification click
    participant SW as Actual service worker
    participant Tab as Suitable same-origin tab
    participant Web as Authenticated Messages page
    Person->>SW: Notification interaction
    SW->>SW: Close notification; fixed /messages destination
    SW->>Tab: Focus/navigate existing tab, or open same-origin tab
    Tab->>Web: Current session and messaging permissions
    Note over SW,Web: No private destination ID and no automatic message-read call
```

## 16. Receipt and recovery isolation

Neither provider acceptance, worker display nor notification click acknowledges message bodies or advances private reads. Only the existing applied-body acknowledgement and visible-reading rules establish TS-RT-011 receipt states. No push work is created by typing, presence, receipts, read positions, archive, recovery, reconnection or preference changes. Durable notification work uses separate tables and does not replace the messaging recovery journal.

## 17. Performance measurements

All nine controlled workloads have passing measurements, combining two immutable completed workloads from the initial failed invocation and seven from the successful 95.329-second continuation. The original complete command duration was not captured and is not reconstructed. The [benchmark report](messaging-push-benchmark.md) records each workload's scope, original artifact/source hashes, query counts, retries, interruption, cleanup and memory observations.

| Actual local workload | Complete canonical creation | Controlled processing | Accepted requests | Physical maximum |
| --- | ---: | ---: | ---: | ---: |
| 1,000 conversations, one recipient/device, one consumer | 68.029s; 26,000 driver statements | 23.208s; 3,305 driver statements | 1,000 | 4 |
| 1,000 conversations, one recipient/ten devices, four consumers | 71.789s; 26,000 driver statements | 145.351s; 32,725 driver statements | 10,000 | 16 |

These are local controlled observations, approximately 43.089 and 68.799 jobs/second. Creation includes ordinary message/conversation, participant, recovery and permission work; it is not push-only overhead. Four consumers are four real processor instances in one fixture process, sharing a 12-connection pool, rather than a single default processor or four deployed realtime replicas. A production processor owns its separate two-connection pool. Ciphertext and VAPID signatures were verified for every controlled request; real provider/network/OS latency is absent.

Other actual workloads verify 75 jobs across three devices, a 100-message burst, 1,000 distinct invalid devices across 100 recipients, bounded 429/503 recovery, four interrupted physical requests with stale-lease rejection, 30 disabled plus 30 enabled transaction samples, and retention preserving genuine record counts. The unpaired sequential transaction samples showed an 18.180ms median difference; they are not a causal production overhead estimate.

A separate 68.431-second plan-only invocation created 1,000 genuine message transactions, ten subscriptions and 10,000 job rows with zero provider requests. Its rolled-back `EXPLAIN ANALYZE` claim measured 0.287ms planning / 5.271ms execution; the near-all-ready queue used a sequential scan and sort, not an asserted universal index scan. Authorisation measured 29.803ms planning / 0.972ms execution using the lease and canonical metadata indexes, with no body access. The 10,000-job relation/index allocation was 4,857,856 bytes and the ten-subscription allocation 114,688 bytes. Those allocations cannot be divided into a guaranteed per-row production price.

The separate continuation report's storage snapshot concerns 1,281 jobs and 1,011 subscriptions (1,400,832 and 1,392,640 relation/index bytes). Its grouped query timings and estimated plans describe that fresh continuation schema, not the cleaned original large datasets. Heap deltas exclude setup and are not peak RSS or a zero-leak proof. No real customer subscription, external provider delivery or production capacity claim is included.

## 18. Estimated infrastructure costs

These are arithmetic scenarios, not observed production costs or capacity. The feature adds no Railway service. Its incremental resource use shares the existing realtime process and PostgreSQL, and existing plan usage credits may cover some additional usage.

Assume five notifications per **active device** per day after consolidation, a continuous 30-day month and an illustrative 4 KiB outbound allowance per attempt including protocol overhead. The allowance is not a packet capture. Retries multiply attempt traffic; multiple devices multiply work even for the same person. Registered users, registered devices, active subscribers and concurrent sockets are different populations.

| Active devices assumed | Attempts/month at five/day | Illustrative outbound GB/month | Egress-only resource charge |
| ---: | ---: | ---: | ---: |
| 1,000 | 150,000 | 0.6144 | $0.03072 |
| 10,000 | 1,500,000 | 6.144 | $0.3072 |
| 100,000 | 15,000,000 | 61.44 | $3.072 |

Using Railway's documented **container** resource rates checked on 16 December 2026, an incremental monthly model is approximately `$20 × mean added vCPU + $10 × mean added RAM GB + $0.15 × added volume GB + $0.05 × outbound GB`. These rates are separate from VM/sandbox pricing and workspace minimums. An entirely hypothetical 0.1 mean vCPU, 0.128 GB RAM, 1 GB disk and 10 GB outbound yields $3.93 in resource usage; this allocation is not inferred from the local benchmark. See [Railway's pricing documentation](https://docs.railway.com/pricing/plans#resource-usage-pricing).

The benchmark separately measures encrypted payload bytes; those exclude headers, TLS, DNS and provider overhead. PostgreSQL allocation, indexes, WAL, backups, vacuum/reuse, mailbox retention and revoked generations also affect costs. One mailbox is reused for a device-generation/conversation, so notification count is not equivalent to retained row count. Measured storage and its dataset limits appear in section 17 and the benchmark report. No total production bill or supported subscriber level is claimed.

## 19. Files created and modified

The change contains 47 created and 21 modified files. Ignored test credentials, aggregate logs, controlled benchmark artifacts and fictional screenshots remain under `dist/`; they are evidence rather than application source.

Created:

- [benchmarks/messaging-push.ts](../benchmarks/messaging-push.ts)
- [db/migrations/015_browser_push_notifications.sql](../db/migrations/015_browser_push_notifications.sql)
- [docs/browser-push-notifications.md](../docs/browser-push-notifications.md)
- [docs/messaging-push-benchmark.md](../docs/messaging-push-benchmark.md)
- [docs/ts-rt-012-handover.md](../docs/ts-rt-012-handover.md)
- [public/push-icon-192.png](../public/push-icon-192.png)
- [public/push-icon-512.png](../public/push-icon-512.png)
- [public/sw.js](../public/sw.js)
- [realtime/src/push/runtime.ts](../realtime/src/push/runtime.ts)
- [shared/browser-push.ts](../shared/browser-push.ts)
- [shared/server/push-config.ts](../shared/server/push-config.ts)
- [shared/server/push-eligibility.ts](../shared/server/push-eligibility.ts)
- [shared/server/push-outbox.ts](../shared/server/push-outbox.ts)
- [shared/server/push-processor.ts](../shared/server/push-processor.ts)
- [shared/server/push-subscription-security.ts](../shared/server/push-subscription-security.ts)
- [shared/server/push-transport.ts](../shared/server/push-transport.ts)
- [src/app/api/notifications/push/preferences/route.ts](../src/app/api/notifications/push/preferences/route.ts)
- [src/app/api/notifications/push/status/route.ts](../src/app/api/notifications/push/status/route.ts)
- [src/app/api/notifications/push/subscriptions/current/route.ts](../src/app/api/notifications/push/subscriptions/current/route.ts)
- [src/app/api/notifications/push/subscriptions/route.ts](../src/app/api/notifications/push/subscriptions/route.ts)
- [src/app/manifest.ts](../src/app/manifest.ts)
- [src/components/push/notification-settings.tsx](../src/components/push/notification-settings.tsx)
- [src/components/push/push-provider.tsx](../src/components/push/push-provider.tsx)
- [src/lib/push/api-runtime.ts](../src/lib/push/api-runtime.ts)
- [src/lib/push/api.ts](../src/lib/push/api.ts)
- [src/lib/push/client/api.ts](../src/lib/push/client/api.ts)
- [src/lib/push/client/auth-cleanup.ts](../src/lib/push/client/auth-cleanup.ts)
- [src/lib/push/client/browser.ts](../src/lib/push/client/browser.ts)
- [src/lib/push/client/controller.ts](../src/lib/push/client/controller.ts)
- [src/lib/push/config.ts](../src/lib/push/config.ts)
- [src/lib/push/repository.ts](../src/lib/push/repository.ts)
- [tests/browser-push-api.test.ts](../tests/browser-push-api.test.ts)
- [tests/browser-push-provider.test.ts](../tests/browser-push-provider.test.ts)
- [tests/browser-push-security.test.ts](../tests/browser-push-security.test.ts)
- [tests/browser/browser-push-adapter.ts](../tests/browser/browser-push-adapter.ts)
- [tests/browser/messaging-push-browser.test.ts](../tests/browser/messaging-push-browser.test.ts)
- [tests/browser/push-worker-probe.ts](../tests/browser/push-worker-probe.ts)
- [tests/integration/messaging-browser-push.test.ts](../tests/integration/messaging-browser-push.test.ts)
- [tests/integration/messaging-push-migration.test.ts](../tests/integration/messaging-push-migration.test.ts)
- [tests/integration/messaging-push-outbox.test.ts](../tests/integration/messaging-push-outbox.test.ts)
- [tests/messaging-push-client-fixture.ts](../tests/messaging-push-client-fixture.ts)
- [tests/messaging-push-client.test.ts](../tests/messaging-push-client.test.ts)
- [tests/messaging-push-react.test.ts](../tests/messaging-push-react.test.ts)
- [tests/messaging-push-worker.test.ts](../tests/messaging-push-worker.test.ts)
- [tests/push-test-provider.ts](../tests/push-test-provider.ts)
- [tests/realtime-push-processor.test.ts](../tests/realtime-push-processor.test.ts)
- [tests/realtime-push-transport.test.ts](../tests/realtime-push-transport.test.ts)

Modified:

- [.env.example](../.env.example)
- [README.md](../README.md)
- [docs/messaging.md](../docs/messaging.md)
- [docs/realtime-benchmark.md](../docs/realtime-benchmark.md)
- [docs/realtime.md](../docs/realtime.md)
- [next.config.ts](../next.config.ts)
- [package-lock.json](../package-lock.json)
- [package.json](../package.json)
- [realtime/src/config.ts](../realtime/src/config.ts)
- [realtime/src/server.ts](../realtime/src/server.ts)
- [src/app/account/account-controls.tsx](../src/app/account/account-controls.tsx)
- [src/app/account/page.tsx](../src/app/account/page.tsx)
- [src/app/layout.tsx](../src/app/layout.tsx)
- [src/components/navbar-auth-button.tsx](../src/components/navbar-auth-button.tsx)
- [src/hooks/messaging/use-conversations.ts](../src/hooks/messaging/use-conversations.ts)
- [src/lib/messaging/repository.ts](../src/lib/messaging/repository.ts)
- [tests/browser/messaging-browser-fixture.ts](../tests/browser/messaging-browser-fixture.ts)
- [tests/browser/messaging-browser.test.ts](../tests/browser/messaging-browser.test.ts)
- [tests/browser/realtime-browser.test.ts](../tests/browser/realtime-browser.test.ts)
- [tests/messaging-unread-client.test.ts](../tests/messaging-unread-client.test.ts)
- [tsconfig.messaging.json](../tsconfig.messaging.json)

Migrations 001–014, normal environment files, live Railway configuration and repository instructions are unchanged. The tracked example environment uses safe placeholders.

## 20. Acceptance criteria checklist covering AC-001 through AC-030

AC-001 through AC-030 pass within the documented controlled verification scope. Unsuccessful and superseded diagnostics receive no final-pass credit. Letters refer to the dedicated A–Q browser scenarios, supplemented by real PostgreSQL and unit evidence; section 24 defines native, controlled and simulated boundaries.

| Criterion | Evidence | Status |
| --- | --- | --- |
| AC-001 disabled defaults | A; clean/populated migration and lazy preference tests | PASS |
| AC-002 explicit eligible adult opt-in | B; trusted account API | PASS |
| AC-003 no automatic permission prompt | A/B/C; native call/activation observations | PASS |
| AC-004 ineligible registration denied | M; direct API and PostgreSQL eligibility matrix | PASS |
| AC-005 authenticated session/device ownership | B/J; native session deletion, expiry and generation tests | PASS |
| AC-006 idempotent registration | B/H; stable generation and encrypted-row fingerprint | PASS |
| AC-007 committed message intent | D; authoritative message/outbox transaction | PASS |
| AC-008 rollback leaves no work | PostgreSQL rollback regression | PASS |
| AC-009 no provider call inside message transaction | D/N; separated repository and worker, controlled provider | PASS |
| AC-010 no sender self-notification | A/Q; PostgreSQL sender exclusion | PASS |
| AC-011 read-before-dispatch suppression | F; genuine committed private read | PASS |
| AC-012 burst consolidation | G; fixed 30-second cap and 60-second interval regressions | PASS |
| AC-013 no private notification content | D/E/P; strict encrypted payload and actual worker output | PASS |
| AC-014 blocking/access withdrawal | K; full SEND policy and PostgreSQL suppression | PASS |
| AC-015 guardian revocation | L; actual intended recipient and current relationship | PASS |
| AC-016 independent device removal | I; session/device isolation tests | PASS |
| AC-017 account-wide opt-out | I/J; transactional generation revocation/cancellation | PASS |
| AC-018 logout/account-switch protection | J/P; stale-response/disposal RED–GREEN, server session ownership | PASS |
| AC-019 invalid/expired endpoint cleanup | N; 404/410 revocation and sibling-job cancellation | PASS |
| AC-020 bounded provider retries | N; Retry-After, backoff, finite attempts and circuit pause | PASS |
| AC-021 restart/lease recovery | O; genuine concurrent claims and old-token rejection | PASS |
| AC-022 original work expiry | N/O; PostgreSQL clock and final TTL/authority checks | PASS |
| AC-023 fixed same-origin click destination | P; native existing-tab path and disclosed closed-window bridge | PASS |
| AC-024 push does not establish receipts | Q; Sent through push/click, then genuine applied-body Delivered | PASS |
| AC-025 unsupported/denied still permits messaging | C/M; actual permission state and ordinary authenticated messaging | PASS |
| AC-026 no private worker cache | P; actual worker storage and VM privacy tests | PASS |
| AC-027 outbound/credential security | Six transport tests; AEAD/HMAC, strict API and restricted-role checks | PASS |
| AC-028 bounded independent processor | N/O; concurrency, cancellation, separate runtime pool and benchmarks | PASS |
| AC-029 existing realtime functionality | All seven existing browser suites plus full database regressions | PASS |
| AC-030 full automated validation | Unit/database/type/lint/build checks, final three push runs and complete matrix | PASS |

## 21. Automated test results

Clean baseline: 913/913 unit tests and lint passed. After the independently proven inbox reconciliation correction and browser readiness/diagnostic refinements, every fresh standard check passed below. The final browser matrix uses this corrected production build; prior candidate results remain archived.

Observed local environment: Windows, Node.js 24.10.0, Next.js 16.5.1, React 19.3.1, `pg` 8.23.1, Socket.IO 4.8.4, Playwright Core 1.66.0, installed desktop Microsoft Edge, `web-push` 4.0.0 and `ipaddr.js` 2.3.0. All database evidence uses the explicitly isolated PostgreSQL/PostGIS instance and two disposable databases.

| Validation | Result | Recorded duration |
| --- | --- | ---: |
| `npm test` | 993/993 PASS; no failed/skipped/cancelled/todo tests | 34.225s native; 34.703s command |
| `npm run lint` | PASS; zero warnings | 39.573s command |
| `npm run messaging:typecheck` | PASS | 28.958s command |
| `npm run realtime:typecheck` | PASS | 21.072s command |
| `npm run realtime:client:typecheck` | PASS | 21.845s command |
| `npm run messaging:test:db` | 226/226 PASS | 51.585s native; 51.942s command |
| `npm run realtime:test:db` | 67/67 PASS | 28.669s native; 29.059s command |
| `npm run build` | PASS; `BigygcbvYaa6UMLID22hd` | 10.101s command |
| `npm run realtime:build` | PASS | 2.124s command |

The web build uses `NEXT_PUBLIC_REALTIME_URL=http://127.0.0.1:3001` with web origin `http://localhost:3000`. Dedicated non-production VAPID/storage credentials stayed untracked; website child processes exclude the processor's private signing/contact/database settings. The final client-artifact scan checked 29 files and 1,340,781 bytes against four test credential values and found no private VAPID, storage or server-auth secret value. Command logs, native footers and exit/timing records are under `dist/ts-rt-012/`.

Real PostgreSQL coverage includes clean/populated 014→015 upgrades with no history backfill; exact preservation of old preferences, read generations, receipts, private cursors and recovery; transactional intent/rollback/idempotency; current unread/policy/session suppression; overlapping claims and old-token rejection; expired-batch restart; fixed consolidation limits; and actual restricted-role execution while message-body/old-private-preference access and ordinary writes are denied. Node/React/actual-worker-source tests include the proven old-controller cleanup race and real periodic sweep/shutdown bounds.

The complete final browser matrix passed 220/220 native test records across 186 distinct cases, including all three consecutive push repetitions. Every full execution verified the same frozen application/config/test membership, SHA-256 values, 56 compiled realtime files and build before/after, plus both disposable database schemas/connections/tables/roles, app ports and native profiles. No unsuccessful diagnostic receives repetition credit. The independent [final validation summary](../dist/ts-rt-012/final-validation-summary.json) cross-checks native logs, exact unfocused commands, exit records, hashes, cleanup and benchmark provenance.

| Existing complete browser suite | Required cases | Final result | Native duration |
| --- | ---: | --- | ---: |
| Realtime authentication/transport | 17 | 17/17 PASS | 54.369s |
| HTTP messaging | 20 | 20/20 PASS | 90.961s |
| Live messaging | 54 | 54/54 PASS | 511.789s |
| Durable recovery | 24 | 24/24 PASS | 580.994s |
| Typing | 19 | 19/19 PASS | 497.862s |
| Presence/privacy | 19 | 19/19 PASS | 542.584s |
| Delivery/read receipts | 16 | 16/16 PASS | 456.234s |

After the separate supplementary screenshot fixture, both disposable databases again had zero fixture schemas, other connections, application tables and temporary roles; application ports and native profiles were clean. The [guarded END report](../dist/ts-rt-012/final-resource-cleanup-report.json) confirms the exact task container and its anonymous volume were removed at 12:23 UTC, ports 3000/3001/64850 were free, the cached PostGIS image remained present and all four pre-existing containers retained their IDs and running state. No database work ran after teardown.

## 22. Three consecutive push browser suite results

The corrected final production build is `BigygcbvYaa6UMLID22hd`. Its complete freeze contains 393 source/config/test files and 56 compiled realtime files, SHA-256 `57343ec7b86b440b48c7c48c36ee8c47d6f6e602375241b74a7aee7c0bd7751c`. Every full repetition must retain exact membership and hashes plus independently clean databases, application ports and native profiles. Runtime, tests, configuration, icons and migrations remain frozen. The earlier `YWjvPaTV_c66-VO2ylkk0` / dff75c candidate evidence remains archived under `diagnostic-before-inbox-fix`.

| Complete final push run | Result | Native test duration | Verification |
| --- | --- | ---: | --- |
| Run 1 | 17/17 PASS; no skipped/cancelled/todo tests | 206.555s | Exact 393 source/56 compiled hashes and clean databases/ports/profiles |
| Run 2 | 17/17 PASS; no skipped/cancelled/todo tests | 212.853s | Same exact hashes and clean resources; no focused selection |
| Run 3 | 17/17 PASS; no skipped/cancelled/todo tests | 221.527s | Same exact hashes and clean resources; no focused selection |

The initial complete 17-case diagnostic passed 15 and failed A/B; it receives no streak credit. A later full execution passed 17/17 in 222.492s, then the next execution failed Q with 16/17 in 248.462s, resetting that streak. The subsequent dff75c candidate passed three full runs consecutively in 223.800s, 232.928s and 221.636s; each Q artifact recorded one actual PushEvent, one original successful native display and one notification. Those genuine results remain preserved, without explaining the earlier timeout. They are not credited to the corrected inbox build. All native results, source pins and independent cleanup records are retained.

The corrected Bigyg build completed all three new full repetitions above consecutively: 51/51 native test records passed. Each Q observation again recorded one actual PushEvent, one original successful native display and one notification; the same assertions, deadlines and single injection were retained. See the original [run 1](../dist/ts-rt-012/final-push-run1/result.json), [run 2](../dist/ts-rt-012/final-push-run2/result.json) and [run 3](../dist/ts-rt-012/final-push-run3/result.json) records.

## 23. Failed diagnostic executions and corrections

Diagnostic logs remain under `dist/ts-rt-012/`; failed executions receive no final repetition credit.

- Initial registry metadata requests were blocked by the sandbox network policy. The authorised dependency installation then succeeded using the workspace-local cache. The existing ESLint peer-version notices did not require a dependency upgrade. Initial in-progress type checks found an ECDH return-type narrowing, a nullable historical sender and a narrow child-environment type; those were corrected before the passing final checks.
- The first processor unit run passed 10/15. Its failures used the controlled fixture's `diagnostics()` and `deliveries()` methods as properties; the corrected oracles passed all 15, followed by additional authority/TTL/startup coverage in the final 991-unit run.
- The first subscription PostgreSQL run passed 12/15 because two tests called old privacy methods instead of the explicit v2 methods. Correcting those calls preserved the exact v1/v2 assertions and gave 15/15.
- Initial outbox integration passed 1/11, then 2/11, while exposing PostgreSQL inference errors for a nullable failure category and timestamp-minus-interval parameters. A focused maintenance diagnostic identified the exact timestamp/interval operator error. Explicit types corrected the production SQL, after which all 11 passed, including a later full rerun after review fixes.
- A real controller regression proved that disposing old account A and later suspending it could discover and clear account B's fresh local ownership. The RED test failed; the fix retains only A's known opaque owner after disposal, scrubs native credentials and forbids discovery from a disposed controller. CAS-fenced cleanup now preserves B, while ordinary document disposal still preserves closed-tab notifications. Final unit coverage includes both cases.
- Five new review regressions failed alongside three passing migration/role checks. They proved expired pending/leased mailboxes retaining an old deadline/ID, an ineffective initial 30-second consolidation cap, stale captured-clock session authority and stale lease completion. A stable active-batch predicate now restarts expired work with fresh bounds/ID/lease state; the cap uses the correct absent-success floor; current expiry checks use the later of supplied time and actual PostgreSQL time. The corrected eight-case suite passed. Final authority and provider TTL are also checked after awaited setup work.
- Focused browser B first failed in 12.569s because `locator.check()` required immediate checkbox mutation while the real control correctly waited for its successful PATCH. The helper now clicks once, awaits the actual 200 response and then the saved state. The next focused B failed in 33.685s because a temporary CDP permission override did not persist as required in that browser context. Context-level native permission setup, asserted before action, corrected this; B then passed in 14.959s.
- D/J/P initially passed 2/3 in 83.232s. The native existing-tab click path passed; the closed-tab **synthetic** notification click called real `clients.openWindow` but received `InvalidAccessError`, with no app-origin activation. A separate 1.604s native proof recorded the exact fixed URL, untrusted event, one native attempt and no WindowClient. The test-only bridge is limited to that exact boundary; the actual handler still makes the native call first, and the resulting real page must pass authentication/no-read assertions. P/Q then passed 2/2 in 33.928s. This does not claim an OS notification click or external push delivery. The [browser API restriction](https://developer.mozilla.org/en-US/docs/Web/API/Clients/openWindow#exceptions) remains documented.
- The first benchmark command completed its 1,000/10,000-job assertions, then failed a 75-job setup prerequisite: advancing only to the minimum due time could make three jobs ready while the fixture waited for eight physical requests. The corrected intended-backlog setup advances to its actual maximum stored deadline without changing production policy. A hash-checked continuation measured the remaining seven workloads, and a separate zero-provider 10,000-row pass measured representative plans/storage. The first invocation's overall wall time was not captured; its original partial metrics are preserved rather than relabelled as a successful full command.
- The first complete push browser execution passed C–Q and failed A/B: 15/17 in 239.385s. A sampled registration before an explicit activation boundary; its exact installing/waiting/active branch was not recorded. B used keyboard `press()` before the real device control was enabled; installed Playwright source confirms that `press()` does not wait for enabled state, and no permission/subscribe call occurred. The tests now wait for actual activated-worker state and the actual visible/enabled control, retain the exact scope/script assertions, then focus and send one key action without replay. The focused A/B proof passed 2/2 in 24.502s and recorded installing → activated plus all six widths. No application change was needed.
- The next complete execution passed 17/17 in 222.492s; the following execution passed A–P but failed Q in 248.462s while waiting for a closed-tab native notification after one provider acceptance. The prior failure artifact omitted the actual extra closed-tab probe, so it cannot establish whether a push event, ownership check or native display failed. Both executions retained exact source hashes and zero-resource cleanup. No production defect or cause has been established, and no production fix is claimed. Passive instrumentation now records the actual PushEvent, native permission, readonly owner/generation/dedup state and original forwarded `showNotification` outcome. An unchanged focused Q passed in 20.094s with one event, one successful native display and one notification, retaining all receipt assertions. The previous streak was discarded; the required three complete passes restart with that failure-safe visibility. The historical failure remains unreproduced rather than being labelled fixed.
- After the three pre-fix push passes and 17/17 realtime regression pass, the full HTTP suite recorded 18 passing and two failed test records in 99.723s: its cross-filter read child failed, which also failed the parent. The selected inbox retained an unread badge after releasing an authorised zero-unread response. The existing helper swallowed a `route.fulfill` rejection before marking delivery complete, so this artifact does not prove browser receipt. A passive full HTTP run passed that child with actual successful forwarding, a finished browser request, ACK cursor 5/unread 0 and cleared badge; it instead failed the unchanged Back/Forward draft child plus parent (18/20 in 85.390s). Another full diagnostic passed 20/20 in 87.300s, with exact expected draft values in editable fields and a successful cross-filter ACK. Both historical failures remain unreproduced; no specific cause is claimed. All original assertions/deadlines remained in those diagnostics, and independent cleanup passed.
- Separately, two meaningful React-hook regressions established a real equal-cursor reconciliation defect: a current read summary cached under Unread could be followed by an older All snapshot, after which the same-cursor acknowledgement returned early and left the badge stale. The 19-test RED run passed 18 and failed that exact row-count assertion; its contrasting newer-incoming case already passed. The minimal production correction reuses the cached authoritative cursor/count through the existing read revision and projection, preserving genuinely newer unread messages and lower-cursor/access fences. The 19 unread plus 42 live-client cases passed 61/61, followed by the fresh 993-unit run. This proven edge case does not establish the cause of the earlier browser timeout.
- Final browser helpers now mark a held response delivered only after forwarding resolves. Back/Forward and post-Dashboard assertions use the first actually editable/no-access-checking snapshot, then assert the original exact body; expected text, editor identity and focus are not readiness predicates. This respects the existing temporary permission mask while retaining draft/privacy assertions, without claiming the archived empty value was caused by that mask. Passive native and HTTP observations remain available, with no injection replay or extended assertion deadline.

Replacing the first freeze initially hit an existing-file guard. The original manifest and pin were preserved under `diagnostic-first-full17/previous-root-runtime-manifest.json` and `previous-root-freeze.json` before capturing the current freeze. No failed result was overwritten or credited. Every actual browser diagnostic independently verified both databases, app ports and owned profiles clean afterward.

## 24. Actual versus simulated browser delivery evidence

| Layer | What was actually exercised | Boundary |
| --- | --- | --- |
| Authentication and policy | Genuine Better Auth cookies, real PostgreSQL actors/sessions, normal API/UI | Fictional disposable accounts |
| Native permission | Real browser permission manager and `Notification.permission`/request method, real user activation | Grant/deny setup is controlled through Playwright/CDP; no claim of manually accepting an OS prompt |
| PushManager provisioning | Native-shaped P-256/auth material and native API contract checks | Explicit test adapter; no vendor enrolment or customer endpoint |
| Encryption and authentication | Actual maintained `web-push` ciphertext and ES256 VAPID | Controlled receiver decrypts/verifies the real bytes without a provider network request |
| Provider outcomes | Exact success/404/410/429/5xx, interruption and bounded recovery | Controlled transport responses, not a vendor availability/SLA test |
| Worker registration | Actual same-origin worker script, root scope and activated state | Final Next.js production build |
| Push arrival | CDP delivery invokes the actual native worker PushEvent | Simulated provider arrival, not external Web Push |
| Notification display | Actual `showNotification`, native `getNotifications`, generic content and ownership/dedup checks | API-visible native notification; no assertion about OS visual presentation or human attention |
| Existing-tab click | Real worker handler calls native navigate/focus to the fixed destination | Synthetic NotificationEvent, not a real OS click |
| Closed-tab click | Real handler/native `openWindow` first, exact URL/error proof, real new page/auth/no-read checks | Strictly disclosed Node window bridge only after the proven synthetic-event activation restriction |
| Viewports and keyboard | Actual browser Space/Enter, six desktop/mobile-width settings captures and geometry | Desktop Edge at mobile widths, not a physical iPhone/Android push certification |
| External end-to-end delivery | Not attempted | No customer notification, live VAPID credential, production deployment or vendor/OS delivery claim |

Passive Q instrumentation forwards the exact original native call and records event receipt, native permission and opaque ownership/generation/dedup predicates; it adds no injection replay, assertion relaxation or timeout extension. The prior unreproduced display failure remains recorded in section 23. These distinctions apply to all final pass counts and screenshots.

## 25. Desktop and mobile settings screenshots

The final first push run captured the actual Notifications section using fictional accounts. All six enabled-state images were visually reviewed: controls and text wrap without overlap or horizontal clipping. The viewport width describes the browser; the PNG is a section crop, not a full-width screenshot.

| Browser viewport width | Actual enabled PNG pixels | Capture |
| ---: | ---: | --- |
| 320px | 230 × 635 | [Mobile 320](../dist/ts-rt-012/final-push-run1/artifacts/screenshots/notifications-enabled-mobile-320.png) |
| 375px | 285 × 585 | [Mobile 375](../dist/ts-rt-012/final-push-run1/artifacts/screenshots/notifications-enabled-mobile-375.png) |
| 390px | 300 × 585 | [Mobile 390](../dist/ts-rt-012/final-push-run1/artifacts/screenshots/notifications-enabled-mobile-390.png) |
| 768px | 398 × 519 | [Desktop 768](../dist/ts-rt-012/final-push-run1/artifacts/screenshots/notifications-enabled-desktop-768.png) |
| 1024px | 398 × 519 | [Desktop 1024](../dist/ts-rt-012/final-push-run1/artifacts/screenshots/notifications-enabled-desktop-1024.png) |
| 1440px | 398 × 519 | [Desktop 1440](../dist/ts-rt-012/final-push-run1/artifacts/screenshots/notifications-enabled-desktop-1440.png) |

The original [blocked-state full viewport](../dist/ts-rt-012/final-push-run1/artifacts/screenshots/notifications-blocked-desktop-1440.png) is 1440 × 1000 and ends above the device guidance. It is retained as captured and is not evidence of visible blocked guidance. After all 220 mandatory executions, a separate supplementary fixture captured the actual blocked guidance inside the Notifications section at desktop 1440px ([398 × 518 PNG](../dist/ts-rt-012/supplemental-screenshots/notifications-blocked-desktop-1440.png)) and mobile 390px ([300 × 606 PNG](../dist/ts-rt-012/supplemental-screenshots/notifications-blocked-mobile-390.png)). Both were visually reviewed with readable guidance and no clipping/overflow. Fractional CSS clipping edges account for the integer raster dimensions.

The [supplementary observations](../dist/ts-rt-012/supplemental-screenshots/notifications-blocked-settings.json) confirm actual native denied permission, saved account opt-in, zero prompts, zero provisioning attempts, zero stored subscriptions/jobs and zero page errors. This 1/1 passing screenshot fixture receives no mandatory-matrix credit. The [nine-image manifest](../dist/ts-rt-012/screenshots-final.json) records actual dimensions, capture kinds and SHA-256 values; ignored artifacts remain local and must be shared separately if a remote reviewer needs them. All nine final PNGs were visually reviewed.

## 26. Manual verification instructions

Use designated test accounts and browser profiles with non-production credentials and the [operational setup](browser-push-notifications.md). These steps describe a manual smoke test; they are not a claim that external vendor/OS delivery was verified automatically.

1. Sign in as an eligible adult. Open Account → Notifications and confirm the account preference defaults off with no native permission prompt. Turn on **Browser notifications**; confirm this alone does not register the device or request permission.
2. Choose **Enable notifications on this device** with keyboard or pointer, then grant the native permission. Confirm the device shows enabled only after authenticated registration. Reload and confirm the same registration remains active. Repeat with a denied permission and verify the settings guidance plus normal messaging.
3. From a separate authorised tutor/student profile, send a new message while the recipient's conversation is not being read. Allow the ten-second initial delay and up to the five-second sweep, plus provider/OS latency. Verify only the generic TutorSeekers title/body appears. Repeat with the application's tabs closed where the platform supports it.
4. Click with a suitable app tab open, then with none open. Verify the fixed same-origin Messages destination and current authentication. A different signed-in account must see only its own authorised workspace. A notification or click alone must not advance private read state or establish Delivered/Read.
5. Read an incoming body before dispatch and confirm suppression. Send five rapid messages, confirm consolidation and retrieve every persisted message normally. Keep presence/read sharing off and verify the same private-read suppression still works.
6. Register two independent profiles. Disable one device, then send another message and confirm the other registration is preserved. Disable account-wide and verify both registrations/pending work are invalidated. Sign out and switch accounts with a held registration response; old ownership must not reappear.
7. Queue work, then block a direct counterpart or revoke a supervised guardian before processing. Confirm no prohibited push while preserving the existing historical-read rules. Under-18/unknown/ineligible accounts must be denied through both UI and direct authenticated API.
8. In the controlled local provider fixture, exercise 429/503, expiry, 404/410 and an interrupted lease. Confirm finite retries, independent messaging, scoped device revocation and restart recovery. Use 320/375/390/768/1024/1440px to check keyboard operation, actual hit targets, wrapping, explanatory status and independent presence/read controls.

## 27. Local development setup

Follow the [isolated local procedure and exact controlled-suite prerequisites](browser-push-notifications.md#isolated-local-development). Use supported localhost or HTTPS. Generate dedicated non-production VAPID/storage credentials explicitly, keep them untracked and enable only the intended test processes. Tests use disposable loopback PostgreSQL/PostGIS, a production web build, compiled realtime service and a controlled encrypted sender; they do not contact native vendor push services. Ordinary messaging remains usable with push disabled or unsupported.

## 28. Railway deployment instructions

No deployment is performed. Follow the [18-step deployment procedure](browser-push-notifications.md#deployment-procedure) and its exact tested grants: matching runtime-served public VAPID key, independent subscription encryption key, additive 015 migration, restricted processor role, existing realtime process, web release, worker/subscription/readiness checks and aggregate monitoring. The public push key is served by status at runtime; the existing realtime URL remains build-inlined. Preserve the existing authentication secret and ordinary realtime configuration.

## 29. Rollback and credential rotation procedure

Disable push claiming first, retain additive schema and all messaging/private-read/receipt/recovery data, then roll back compatible binaries. Do not reset unrelated preferences or replay historical notifications. VAPID rotation requires explicit native subscription renewal; never silently generate production replacements. Storage-key rotation requires an authorised controlled re-encryption/fingerprint migration retaining the old key, or revocation/cancellation and retirement of the affected encrypted registrations before a new key and explicit re-registration. Revocation alone leaves ciphertext that a new key cannot decrypt. See the operational guide for ordering and accepted-notification limits.

## 30. Outstanding risks and limitations

At-least-once processing may repeat a provider attempt after an interrupted acceptance. Opaque stable IDs and replacement reduce duplicate browser display but do not establish exactly-once delivery. Vendor/OS quotas, browser shutdown, power policies and installed-app requirements can prevent notification delivery. Previously accepted generic notifications may not be retractable. External vendor transport, OS presentation and physical-device clicks were not verified; use the designated-device manual procedure for a separately authorised deployment smoke test.

The archived closed-tab display timeout and two earlier HTTP failures remain without established causes. The equal-cursor inbox defect was independently reproduced and corrected; its relationship to the earlier timeout is unconfirmed. All final repetitions and seven regression suites passed the corrected frozen implementation. Keep the passive observations available for investigating any recurrence.

## 31. Recommendation on readiness for TS-RT-013

Ready for review and TS-RT-013 planning within the controlled verification scope: all 30 acceptance criteria have passing evidence, three final push repetitions and every existing browser suite passed, benchmark/visual evidence is recorded, and disposable resources were removed safely. The operational guide covers deployment, monitoring, rollback and credential rotation. A separately authorised real vendor/OS smoke test remains part of deployment validation. TS-RT-013 is not implemented.
