# TS-RT-010 — Online presence and privacy controls

Work began on 15 December 2026 from clean `main` at `f4ce7fa`. Implementation, backend checks, three consecutive complete presence browser runs, all five existing browser suites, screenshots and disposable-resource teardown are complete. Diagnostics corrected visibility delivery during transport backpressure and a separate shared test-setup boundary race. The verified production web build is `3G9URtyZTjhGnXug4PxLc`. No production database, environment, Railway deployment, commit or push has been changed.

## 1. Executive summary

Eligible adults can explicitly share Online, Away and Offline with currently authorised conversation participants. Sharing defaults to off. Under-18 students and accounts with unknown eligibility never publish presence. Unavailable or restricted information has no dot or status text. Presence uses the existing authenticated socket and remains independent of messages, typing, unread totals and durable recovery.

## 2. Architecture overview

The global presence provider reports coalesced activity and manages connection-owned subscriptions through the existing realtime controller. The server derives identity from the existing authenticated connection registry. One bounded manager batches current session, privacy and canonical communication checks, aggregates devices and delivers scoped status. The database stores only the preference and concurrency marker; current activity is process memory.

```mermaid
sequenceDiagram
    participant V as Authorised viewer
    participant RT as Existing realtime service
    participant DB as PostgreSQL
    V->>RT: subscribe(subscriptionId, conversationIds)
    RT->>DB: Current session, memberships, send policy and opt-in
    DB-->>RT: Authorised adult sharers and internal dependencies
    RT-->>V: Snapshot with conversation grants and deduplicated statuses
    Note over V,RT: No arbitrary account IDs, activity contents or last-seen times
    RT->>DB: Renew current permission before lease expiry
    RT-->>V: Fresh snapshot, including unchanged authorised statuses
```

## 3. Presence state definitions

Online requires opted-in eligible sharing and at least one current authorised source with recent activity; a newly hidden source retains only the short background grace. Away requires connected eligible sources with no sufficiently recent visible activity. Offline is disclosed only for an authorised opted-in adult with no remaining current connection after applicable disconnect grace. Unknown authority, privacy restrictions, under-18 status and unavailable transport produce no indicator, rather than a guessed Offline state.

```mermaid
stateDiagram-v2
    [*] --> Unavailable
    Unavailable --> Online: Fresh authority and visible activity
    Unavailable --> Away: Fresh authority and inactive connected source
    Unavailable --> Offline: Fresh authority and no current connection
    Online --> Away: Five-minute inactivity or all tabs hidden beyond grace
    Away --> Online: Genuine activity or visible return
    Online --> Offline: Final unexpected disconnect and grace expires
    Away --> Offline: Final connection disappears
    Online --> Unavailable: Opt-out, permission loss or unknown authority
    Away --> Unavailable: Opt-out, permission loss or unknown authority
    Offline --> Unavailable: Opt-out or permission loss
```

`Unavailable` is an internal description and is never rendered as a participant status.

## 4. Account eligibility matrix

| Account | May opt in | Default |
| --- | --- | --- |
| Eligible verified tutor with trusted adult age category | Yes | Off |
| Eligible adult student | Yes | Off |
| Eligible adult parent/guardian | Yes | Off |
| Under-18 student | No | Off |
| Unknown age, missing/restricted profile or suspended account | No | Off |
| Administrator | No | Off |

The reused SQL helper checks trusted `messaging_profile.ageCategory='adult'`, enabled messaging, supported account role, required tutor verification and current ban state. This ticket introduces no age-verification workflow or public profile setter. A viewer may see an eligible adult without enabling their own sharing. An authorised under-18 viewer remains unable to publish personal presence, including when a privileged fixture deliberately stores an enabled preference.

## 5. Privacy preference implementation

The authenticated account page contains **Privacy → Show when I’m online**, with UK English help text, labelled checkbox, saving/error states and duplicate-submit protection. Ineligible accounts cannot enable it. Confirmed changes reach the owner's other connected devices; uncertain activity authority expires without falsely changing the last saved preference to off.

`GET /api/account/privacy` returns exactly `{eligible,shareOnlinePresence,version}`. `PATCH` accepts exactly `{shareOnlinePresence,version}`. The version is a nonnegative signed-int64 decimal string. A stale update returns 409 and requires explicit refresh; the client never silently retries an obsolete opt-in. Better Auth supplies the actor, and the server verifies the current session before and after the transaction. Origin/Fetch Metadata checks, strict JSON, 1 KiB streaming body bound, private no-store responses and existing actor-consistency hints apply. Existing bounded rate-limit storage provides 120 reads and 30 writes per member/minute.

## 6. Database migration details

`013_account_presence_privacy.sql` adds `account_presence_preference("userId", "shareOnlinePresence", version)`. Absent rows mean off/version 0, so existing and future accounts need no backfill. The foreign key cascades account deletion. A guard derives the version from actual flag changes and prevents ownership rewrite or deletion/recreation while the account exists. No current status, activity timestamp, last-seen time, device history or browsing history is stored.

The second trigger publishes the minimal transactional `presence.preference_changed` signal only for a real preference change. Rollback and no-op writes do not publish success. The existing API-rate action constraint gains two fixed privacy actions. Previously deployed migrations remain unchanged. Restricted realtime principals need only three additional SELECT columns; the web writer retains its existing separate credentials.

## 7. Socket.IO event contracts

| Direction | Event | Exact fields, in addition to `version:1` |
| --- | --- | --- |
| Client → server | `presence:subscribe` | `subscriptionId`, `conversationIds` |
| Client → server | `presence:activity` | None |
| Client → server | `presence:visibility` | `visible` |
| Server → current viewer socket | `presence:snapshot` | `subscriptionId`, `sequence`, `conversations`, `participants` |
| Server → current viewer socket | `presence:changed` | `subscriptionId`, `sequence`, `participantId`, `status` |
| Server → current viewer socket | `presence:removed` | `subscriptionId`, `sequence`, `participantIds` |
| Server → owner's own sockets | `presence:preference` | `eligible`, `shareOnlinePresence`, `preferenceVersion` |

Subscription/conversation IDs are UUIDs; application participant identifiers are the existing authorised user IDs. Sequences are positive signed-int64 decimal strings. Snapshots contain `{conversationId,participantIds}` grants and deduplicated `{participantId,status}` rows, with at most 50 conversations and 100 participants. Only Online/Away/Offline values exist on the public contract. Exact runtime guards reject extra properties, unsupported versions, invalid identifiers, duplicate/oversized arrays, unscoped participant rows and malformed sequences. The existing 16 KiB incoming transport limit remains. No body, key, pointer coordinate, scroll position, URL, role, email, sender selection, timestamp or hidden reason is accepted or disclosed.

## 8. Subscription management

Each request replaces that socket's entire bounded watch set; an empty set releases it. The selected conversation has priority, followed by visible direct inbox rows with 80px observer overscan. Pagination/search/folder changes and disposal release obsolete rows. The retained 300-summary inbox does not create 300 presence subscriptions. Server grants are per conversation, so authorisation in one conversation cannot paint another restricted row containing the same participant.

Multiple conversations reuse one participant edge per viewer socket. Internal `relationshipUserIds` record current active requested memberships irrespective of opt-in, allowing an initially hidden peer's later opt-in to trigger targeted revalidation. These IDs never authorise a status or enter a browser payload. Source revisions, subscription UUIDs, process ordering, preference versions and captured account/session scopes reject delayed results. The server renews healthy permissions/snapshots; the client has only finite initial-snapshot recovery, rather than continuous subscription or HTTP polling.

## 9. Multiple-device aggregation

Current sources aggregate by participant. A stopped or disconnected tab cannot remove another valid source. One visible active device wins over inactive/hidden siblings. Logout of one session preserves another independently validated session. Session expiry, owner opt-out and known safeguarding loss take precedence over grace. Status does not disclose the number of devices or which conversation a participant is viewing.

```mermaid
flowchart LR
    A[Visible active tab] --> M[Current authorised account aggregate]
    B[Hidden tab] --> M
    C[Independent authenticated device] --> M
    M --> P{Privacy and relationship allowed?}
    P -->|No or unknown| H[No indicator]
    P -->|Yes and one active source| O[Online]
    P -->|Yes and only inactive sources| W[Away]
    P -->|Yes and none after grace| F[Offline]
```

## 10. Inactivity and disconnect timing

| Setting | Production value |
| --- | ---: |
| Inactivity | 300 seconds |
| Hidden-page grace | 30 seconds |
| Unexpected final disconnect grace | 15 seconds |
| Ordinary activity minimum | 60 seconds |
| Permission/snapshot renewal | 60–75 seconds |
| Authoritative permission lease | 90 seconds |
| Receiving/own client freshness | 120 seconds |
| Metadata lookup deadline | 2.2 seconds |

Server and browser elapsed timing use monotonic clocks and lexical native timer wrappers. Session expiry remains authoritative wall-clock data; query-start anchoring conservatively bounds the session's remaining lifetime. Grace derives from fresh owner authority and current activity, not cached last-status text. A short session-indexed grace record lets a committed logout cancel grace even after its transport has already closed. Clocked integration/browser cases advance only trusted presence deadlines and drain actual I/O; independent browser freshness also receives real elapsed-time coverage.

## 11. Safeguarding controls

Every fresh batch reuses the canonical complete conversation send policy: active participants, valid direct/supervised arrangement, account/profile eligibility, guardian relationship and applicable blocks. Historical readability alone does not allow activity disclosure. Under-18 presence is always suppressed, but authorised students can see opted-in adults. No administrator bypass, arbitrary account lookup, public search/profile presence or private supervised recipient subset is introduced.

```mermaid
sequenceDiagram
    participant G as Trusted guardian maintenance
    participant DB as PostgreSQL
    participant RT as Existing realtime service
    participant V as Affected conversation viewers
    G->>DB: Revoke required verified relationship
    DB-->>RT: Committed access/capability invalidation
    RT->>RT: Fence older work and clear affected grants
    RT-->>V: Remove unverified presence
    RT->>DB: Fresh canonical supervised permission check
    DB-->>RT: Arrangement is no longer authorised
    Note over RT,V: No hidden reason or last-seen information is sent
```

## 12. Permission invalidation

Privacy, session, account-access and conversation-capability signals synchronously fence old work before dispatcher admission. Targeted membership/dependency indexes select affected subscriptions. Consecutive notifications requeue every canceled decision through the same bounded lane, so a final unrelated signal cannot strand an earlier owner. Listener unavailability clears unverified presence; listener reconciliation obtains fresh state. Missed notifications cannot establish an indefinite allow cache because fresh SQL and independent leases remain required.

```mermaid
sequenceDiagram
    participant A as Account privacy page
    participant DB as PostgreSQL transaction
    participant RT as Existing realtime service
    participant O as Owner devices
    participant V as Authorised viewers
    A->>DB: Save off with expected version
    DB-->>A: Authoritative off and new version
    DB-->>RT: Committed preference_changed(userId)
    RT->>RT: Fence stale lookups and invalidate affected grants
    RT-->>V: Remove previous presence without a reason
    RT->>DB: Fresh owner and relationship metadata
    RT-->>O: Authoritative private preference off
    Note over O,V: No artificial grace applies to confirmed privacy withdrawal
```

## 13. Activity rate limiting

Strict shape validation precedes admission and SQL. Each source has a 12-packet burst replenished at one token per two seconds; ordinary accepted activity is additionally spaced by at least 60 seconds. Keyboard/pointer/touch/scroll listeners coalesce locally and never inspect their contents or locations. Ordinary activity is volatile. Visibility and subscription replacement use connected current owned emission, preserving one-shot state during polling/upgrade backpressure while refusing offline or obsolete-account publication. Empty unsubscriptions always release state, while replies and optional owner lookup remain budgeted; fresh empty releases perform no SQL. The visibility correction passes the actual-adapter regressions and all three complete final presence browser runs.

## 14. Memory and resource cleanup

The manager caps 20,000 sources, 40,000 accounts, 100,000 conversation edges, 100,000 authorised participant edges and 200,000 internal relationship edges. Per-socket limits remain 50 conversations/100 peers. The queue holds at most 256 jobs, with at most eight physical lookups. A logical timeout cannot free a physical slot while its adapter still runs. One indexed expiry queue/timer processes at most 500 due entries before yielding. Idle accounts expire after 90 seconds; grace-session indexes last only for current grace. Shutdown releases feature maps, indexes, queued requests and timers; pool/session cleanup retains its existing bounded lifecycle.

Final teardown independently confirmed both disposable databases had zero fixture schemas, other connections, application tables and temporary roles; all native profiles were removed. The exact task container `tutorseekers-rt010-a701abf` and its anonymous volume were removed using the guarded end-only cleanup. Ports 3000, 3001 and 64650 are free. All four pre-existing normal containers remained running, and the cached PostgreSQL/PostGIS image was preserved. No other container, image, normal environment or production resource was changed.

The existing connection registry remains the authority. Presence stores only the feature state needed for current connections/subscriptions. It neither copies credentials nor opens another socket, room subscription or service. Overload suppresses optional information and preserves ordinary authenticated HTTP messaging.

## 15. Accessibility implementation

Presence uses status text or screen-reader equivalents alongside contrasting 9–12px avatar dots, so colour is not the sole signal. Individual supervised participants receive individual statuses. Dots do not pulse, take focus or create busy live announcements. Account controls have accessible labels, saving/error states and explicit refresh on conflict. Existing participant information remains when status is unknown. All three final runs passed six-width browser validation with long names/subjects/drafts, the existing 390px history minimum, typing-row stability, focus/caret and Send visibility.

## 16. Performance measurements

The final local benchmark passed 13 manager workloads, a held-adapter physical-limit case and 402 actual PostgreSQL metadata SELECTs in 14.391 seconds. Smooth 10,000-source admission took 846.202ms of measured workload time and 114.469ms cleanup, with at most eight physical lookups and 120 waiting jobs. Retained heap growth was 39,033,448 bytes and ended 245,384 bytes above baseline after cleanup; runtime/GC noise prevents a zero-byte leak claim. All maps, edges, grace-session indexes, work and timers reached zero.

The dense 100,000-participant/200,000-dependency workload initially took 37,862.831ms. Repeated unchanged watcher scans were reproduced in a permanent unit regression, then removed through status/version output memoisation. The same sends/lookups/edge counts took 1,126.148ms afterward. Other observations did not all improve and remain documented. The final own/one/fifty-conversation query means were 9.889/9.920/13.636ms; 100 fifty-conversation batches through four connections took 784.682ms. Every sampled batch issued one SELECT. One thousand ordinary activity calls added zero SQL, writes or application notifications. See the [complete measured report](messaging-presence-benchmark.md) for both runs, plans, payload sizes, overload and cleanup evidence.

The three final browser runs measured lost-renewal expiry at 120,016.622 / 119,996.219 / 120,017.786ms with the real browser clock and continuously connected sockets. Each sample coalesced 112 physical interactions to exactly one activity packet and zero activity-triggered permission queries. Confirmed opt-out reached viewer withdrawal in 97.669 / 99.110 / 102.285ms and persisted across owner devices and sessions. These are local observations, not latency guarantees or production capacity measurements.

## 17. Estimated network activity

These are arithmetic estimates for continuously active concurrent accounts with one socket and one authorised peer, a 30-day month, 60-second activity and 60–75-second renewal. They include activity, snapshot and private preference JSON; transport framing, TLS, authentication/recovery, status/visibility changes, more peers and devices add traffic.

| Concurrent active accounts | Activity events/second | Permission renewals/second | Estimated JSON GB/30 days |
| ---: | ---: | ---: | ---: |
| 100 | 1.67 | 1.33–1.67 | 1.658–2.035 |
| 1,000 | 16.67 | 13.33–16.67 | 16.580–20.347 |
| 10,000 | 166.67 | 133.33–166.67 | 165.802–203.472 |

The example encoded activity/visibility/snapshot/private-preference sizes are 35/52/332/104 bytes. These estimates and synthetic manager measurements do not prove production concurrent capacity. Registered accounts without a connection/subscription generate no presence activity.

## 18. Confirmation of durable recovery isolation

Presence has no journal append, recovery cursor, unread/read/archive update, message creation or conversation timestamp path. Only explicit privacy operations persist preference/version and existing bounded API quota state. Ordinary activity performs no PostgreSQL write or NOTIFY. Actual manager/PG/socket tests and all three complete presence browser runs preserved business, preference and recovery fingerprints, with independent typing still functional. The complete existing recovery/typing suites are separately listed compatibility checks.

## 19. Files created and modified

Final inventory: **80 changed paths** - 33 tracked modifications and 47 new files. This comprises 57 backend/client/test paths, six documentation paths and 17 final screenshots. Ignored `dist/` artifacts are excluded. The four groups below list the 63 code/documentation paths; the screenshot group lists the additional 17 paths.

Grouping follows implementation ownership: backend includes API/shared contracts and package scripts; client includes browser code and server-rendered layout wiring; tests includes benchmark sources and the messaging test configuration.

**Backend (22)**

```text
db/migrations/013_account_presence_privacy.sql
package.json
realtime/src/database.ts
realtime/src/notifications/dispatcher.ts
realtime/src/notifications/handlers.ts
realtime/src/notifications/listener.ts
realtime/src/notifications/messaging-store.ts
realtime/src/notifications/types.ts
realtime/src/presence/presence-manager.ts
realtime/src/server.ts
realtime/src/socket.ts
shared/account-privacy.ts
shared/realtime/database-events.ts
shared/realtime/database-event-types.ts
shared/realtime/events.ts
shared/realtime/index.ts
shared/realtime/presence-events.ts
shared/server/presence-eligibility.ts
src/app/api/account/privacy/route.ts
src/lib/account-privacy/api.ts
src/lib/account-privacy/repository.ts
src/lib/account-privacy/service.ts
```

**Client (17)**

```text
src/app/account/page.tsx
src/app/layout.tsx
src/app/messages/messages-workspace.tsx
src/components/messaging/conversation-list.tsx
src/components/presence/presence-indicator.tsx
src/components/presence/presence-provider.tsx
src/components/presence/privacy-settings.tsx
src/components/realtime/realtime-bindings.tsx
src/hooks/messaging/use-conversation-presence.ts
src/hooks/messaging/use-visible-presence-rows.ts
src/lib/presence/client/activity.ts
src/lib/presence/client/controller.ts
src/lib/presence/client/presence-state.ts
src/lib/presence/client/privacy-api.ts
src/lib/presence/client/subscriptions.ts
src/lib/realtime/client.ts
src/lib/realtime/connection-controller.ts
```

**Tests (18)**

```text
benchmarks/messaging-presence.ts
tests/browser/messaging-browser-fixture.ts
tests/browser/messaging-presence-browser.test.ts
tests/browser/messaging-recovery-browser.test.ts
tests/browser/messaging-recovery-observer.ts
tests/browser/realtime-browser.test.ts
tests/integration/messaging-account-privacy.test.ts
tests/integration/messaging-draft-access.test.ts
tests/integration/messaging-reply-permissions.test.ts
tests/integration/realtime-auth.test.ts
tests/integration/realtime-notifications.test.ts
tests/integration/realtime-presence.test.ts
tests/messaging-account-privacy.test.ts
tests/messaging-presence-client.test.ts
tests/messaging-presence-react.test.ts
tests/messaging-presence-transport.test.ts
tests/realtime-presence.test.ts
tsconfig.messaging.json
```

**Docs (6)**

```text
docs/messaging.md
docs/messaging-presence-benchmark.md
docs/realtime.md
docs/realtime-benchmark.md
docs/ts-rt-010-handover.md
README.md
```

**Screenshots (17)**

```text
docs/images/ts-rt-010/presence-away-desktop.png
docs/images/ts-rt-010/presence-direct-1024.png
docs/images/ts-rt-010/presence-direct-1440.png
docs/images/ts-rt-010/presence-direct-320.png
docs/images/ts-rt-010/presence-direct-375.png
docs/images/ts-rt-010/presence-direct-390.png
docs/images/ts-rt-010/presence-direct-768.png
docs/images/ts-rt-010/presence-offline-desktop.png
docs/images/ts-rt-010/presence-online-desktop.png
docs/images/ts-rt-010/presence-supervised-1024.png
docs/images/ts-rt-010/presence-supervised-1440.png
docs/images/ts-rt-010/presence-supervised-320.png
docs/images/ts-rt-010/presence-supervised-375.png
docs/images/ts-rt-010/presence-supervised-390.png
docs/images/ts-rt-010/presence-supervised-768.png
docs/images/ts-rt-010/privacy-disabled.png
docs/images/ts-rt-010/privacy-enabled.png
```

All 12 existing migrations 001-012 are unchanged; migration 013 is additive. Dependency versions, all non-script `package.json` fields, `package-lock.json`, `AGENTS.md`, tracked `.env.example` and deployment configuration are unchanged. The only package script changes are `messaging:test:presence`, `messaging:benchmark:presence` and serialized `realtime:test:db`.

Private ignored environment file contents were not inspected or edited; test process overrides use explicitly disposable infrastructure. Git cannot establish ignored-file history. No commit, push or deployment was performed. The machine-readable inventory records the exact baseline, timestamp, classification and checked paths.

## 20. Acceptance criteria checklist

All 30 acceptance criteria pass within the documented local automated scope. Evidence letters refer to the dedicated browser scenarios; the full command results, screenshots and cleanup evidence follow.

| Criterion | Evidence | Final status |
| --- | --- | --- |
| AC-001 defaults off | A; clean/populated migration and account API | PASS |
| AC-002 adult opt-in/out | B/C; real authenticated API and versioned repository | PASS |
| AC-003 under-18 cannot publish | H/I; server eligibility, API and socket tests | PASS |
| AC-004 unknown eligibility cannot publish | API/PG matrix and strict SQL helper | PASS |
| AC-005 authorised viewers only | E/I/J; canonical policy/outsider socket tests | PASS |
| AC-006 Online | B; actual source/receiver aggregation | PASS |
| AC-007 Away | D/F; default-deadline controlled clocks | PASS |
| AC-008 activity restores Online | D/F; genuine native input | PASS |
| AC-009 Offline and grace | E/G; physical source/session cleanup | PASS |
| AC-010 off has no indicator | A/C; no misleading Offline | PASS |
| AC-011 one device preserves another | E/F; independent/same-session tests | PASS |
| AC-012 owner preference propagation | C; private scoped hint/version races | PASS |
| AC-013 blocking | J; historical-read versus send-policy matrix | PASS |
| AC-014 guardian revocation | I; actual revoke/new relationship | PASS |
| AC-015 suspended/restricted suppression | API/PG matrix, J and held results | PASS |
| AC-016 no arbitrary lookup | B/H; malformed/outsider subscriptions | PASS |
| AC-017 stale withdrawal fenced | K; held lookup/snapshot and reversed decisions | PASS |
| AC-018 logout/account clearing | K; by-grace-session and client scope regressions | PASS |
| AC-019 reconnect fresh authority | G/L; actual restart and new subscription IDs | PASS |
| AC-020 no activity writes/journal | N; full PG fingerprints and benchmark | PASS |
| AC-021 messaging state unchanged | N; unread/read/order/timestamp evidence | PASS |
| AC-022 bounded processing | M; hard edge/queue/heap/timer/admission limits | PASS |
| AC-023 independent typing | N; actual typing and complete existing suite | PASS |
| AC-024 HTTP messaging survives outage | Optional-failure case and HTTP-only suite | PASS |
| AC-025 no activity history/private content | Exact validators; schema/payload inspection | PASS |
| AC-026 accessible persistent preference | B/C/O; real React/API/session tests | PASS |
| AC-027 responsive presence | O; all six widths and unchanged history minimum | PASS |
| AC-028 colour-independent status | O; visible/screen-reader labels and non-live semantics | PASS |
| AC-029 all resources released | K/L; real service shutdown and fixture cleanup | PASS |
| AC-030 prior functionality retained | Complete units/DB/builds and all five existing browser suites | PASS |

## 21. Automated test results

| Command/check | Collected result |
| --- | --- |
| Original baseline unit/lint | 801/801 PASS; lint PASS |
| Final `npm test` | 865/865 PASS, 56.610s, zero failed/cancelled/skipped |
| Focused manager tests | 28/28 PASS, including policy/order, grace and fanout regressions |
| Focused client tests | 29/29 PASS, 5.175s, including real React/account/observer/scope and actual Socket.IO transport cases |
| Account privacy API units | 7/7 PASS |
| Account/privacy PostgreSQL | 18/18 PASS, including clean/populated migration and narrow roles |
| Real authenticated presence/PG/Socket.IO | 16/16 PASS, 3.854s including parent |
| `npm run messaging:test:db` | 173/173 PASS, 60.936s |
| `npm run realtime:test:db` | 58/58 PASS, 28.964s, isolated file execution |
| Lint and all three typechecks | PASS; zero lint warnings/errors after removing one unused test binding |
| Realtime production build | PASS after the final manager optimisation |
| Next production build | PASS, 50.114s; `3G9URtyZTjhGnXug4PxLc`, public realtime `http://127.0.0.1:3001` |
| Presence benchmark | 13 workloads + held adapter + 402 SELECTs PASS, 14.391s |
| Dedicated presence browser | Three consecutive complete 19/19 PASS runs: 480.317s, 491.279s and 489.702s; zero failed/cancelled/skipped. Earlier diagnostic results are retained in section 23. |
| `npm run realtime:test:browser` | 17/17 PASS, 42.620s; zero failed/cancelled/skipped |
| `npm run messaging:test:browser` | 20/20 PASS, 82.254s; zero failed/cancelled/skipped; no realtime listener |
| `npm run messaging:test:live` | 54/54 PASS, 406.980s; zero failed/cancelled/skipped |
| `npm run messaging:test:recovery` | 24/24 PASS, 491.572s; zero failed/cancelled/skipped; strict own-preference renewal validation |
| `npm run messaging:test:typing` | 19/19 PASS, 458.527s; zero failed/cancelled/skipped |

Browser tests use fictional accounts, actual installed Edge, real PostgreSQL/PostGIS and Socket.IO, and the production web build. Timed test-clock results are distinguished from real elapsed measurements. Aggregate artifacts remain under ignored `dist/ts-rt-010/`; previous failures are retained separately.

## 22. Three consecutive presence browser suite results

All final runs use production build `3G9URtyZTjhGnXug4PxLc`, Edge `159.0.4402.55` and the same 56 feature source/test hashes. They have no skipped or disabled cases and begin only after independent fixture cleanup. A change to the feature implementation, dedicated presence suite or shared fixture/helper requires a new sequence. A subsequent standalone legacy recovery-observer correction is recorded separately below; it changes none of those 56 files or the application build.

| Consecutive run | Result | Duration | Independent cleanup/source verification |
| --- | --- | ---: | --- |
| 1 | 19/19 PASS; zero failed/cancelled/skipped | 480.317s | Both databases, ports and native profiles clean; 56 hashes unchanged |
| 2 | 19/19 PASS; zero failed/cancelled/skipped | 491.279s | Both databases, ports and native profiles clean; 56 hashes unchanged |
| 3 | 19/19 PASS; zero failed/cancelled/skipped | 489.702s | Both databases, ports and native profiles clean; 56 hashes unchanged |

The separate legacy-test manifest pins `tests/browser/messaging-recovery-browser.test.ts`; corrected recovery/typing verification records its SHA256 before and after each run. This standalone observer correction changes no runtime, dedicated presence test or shared helper, and does not replace the existing three-run evidence.

## 23. Failed diagnostic executions and corrections

- The first privacy database run passed 14/17 in 13.119s. A test cleanup tried to rewrite a revoked guardian record to verified, correctly rejected by existing immutable-history policy; the next narrow-role case and parent consequently failed. Inserting a new verified relationship preserved history and all assertions. The expanded final suite passed 18/18.
- The first presence socket diagnostic executed 10 checks: one passed, nine failed, with later cases unexecuted when separate supervised fixture setup threw. Presence had registered inside the connection lifecycle's prepared phase; its current-owner guard correctly rejected registration. A disposal-guarded microtask now starts it only after authenticated readiness. Separately, the new supervised fixture omitted its explicit guardian ID and was corrected. Original output was truncated by the tool; these counts and causes are recorded rather than a reconstructed TAP log.
- The next complete socket run passed 11/16 in 4.023s. Previously hidden peers had no target index, so enabling/restoring them did not trigger immediate viewer lookup. The internal bounded membership-dependency projection/index fixed this without changing public payloads or permissions. A new test also used an obsolete repository send signature; its input was corrected without changing the send assertion.
- A subsequent socket run passed 14/16 in 3.632s, with only block restoration and its parent failing. Consecutive access signals fenced an owner's earlier refresh but only requeued the last affected source. A deterministic regression reproduced missing Online; every canceled decision now re-enters the same bounded lane. The complete socket suite passed afterward.
- Permanent regressions reproduced logout after its transport had already closed, an older equal-version independent-session result restoring a newer denied private hint, and delayed expiry callbacks reviving expired activity through cached disconnect grace. Fixes add the short grace-session index, preserve older same-policy contributions while rejecting changed policy, and derive grace from fresh owner authority/activity. All focused tests pass.
- The unsubscribe regression observed 45 queries against expected 14 after an exhausted admission budget. Empty replacements now always release state, but budget responses/optional owner work and perform no SQL when owner authority is fresh.
- The first complete benchmark passed correctness/bounds/cleanup but measured 37.863s in the dense edge case. A 100-viewer regression proved repeated unchanged audience work. Output memoisation reduced that measured case to 1.126s while retaining the same sends/lookups; before/after artifacts and slower/noisy observations remain in the benchmark report.
- The first full messaging database run passed 171/173 in 98.071s. The legacy all-event recorder counted the intentionally new own-account preference event as a messaging event. Its fixture now separately validates every private preference packet against that exact authenticated member's authoritative settings, including adult/minor eligibility, off/version 0 and initial delivery. All other events, including unsolicited public presence, still enter the original exact event assertions. No existing assertion or deadline was removed. The full rerun passed 173/173.
- The first full realtime database run passed 54/58 in 12.579s. Typing and presence fixtures used random schemas in one physical database; PostgreSQL NOTIFY channels are database-wide, so each file's genuine mutations contaminated the other's zero-notification window. The realtime database command now isolates test files sequentially. All tests and their intrinsic multi-device/concurrent cases remain enabled; the full isolated rerun passed 58/58 in 28.964s. Independent verification then found both disposable databases free of fixture schemas, other connections, public application tables and temporary roles, with no native browser profiles or application listeners.
- One full lint run found an unused guardian actor binding in the new integration test. Removing it restored zero warnings. An initial small diagnostic probe used the wrong Node ESM/CommonJS import mode; the corrected probe reproduced the reported hint race without any application or database change.
- The first complete production presence browser diagnostic passed 17/19 in 624.493s, with zero cancellations/skips and full cleanup. N passed its business/journal/unread/storage/HTTP isolation assertions, then timed out waiting for its separate post-foreground typing indicator. O timed out at its first Away transition before any screenshot/bounds assertion. All other scenarios, including real 120-second receiving freshness and permission-failure/stale-response cases, passed. Both failures had zero page errors/invalid packets; their causes were initially unresolved and were subsequently established by the focused evidence below. No runtime change or weaker assertion is justified from those timeouts alone. Both databases had zero fixture schemas, other connections, public application tables and temporary roles afterward; application ports and native profiles were clean.
- The focused unchanged-assertion N/O reproduction passed 0/2 in 93.701s and again cleaned both databases, ports and profiles. N proved one genuine start, one accepted lookup, zero rejection and the actual true packet delivered while the foregrounded recipient still had `checkingDraft=true`; its intentionally protected receiver discarded that one-shot signal. The test needs current recipient access readiness before its separate single-input typing proof. O proved the GUI visible packet at controlled time 0, raw true/false at 300,000ms and a current-subscription Away packet at 330,000ms, with no extra activity. Its mobile helper inspected the first matching hidden inbox copy before the selected-header copy. The correction required a visible matching authorised indicator while retaining the full-DOM absence checks, selected-header labels and original geometry/focus assertions. The following focused verification confirmed it without an application or timing-constant change.
- Both fixture corrections passed focused verification, 2/2 in 55.360s (N 27.229s; O 24.975s), with zero failed/cancelled/skipped and complete cleanup. N retained every isolation assertion, then awaited actual foreground access readiness before its original one input/typing deadline. O explicitly recorded the hidden inbox and visible selected indicator, required a visible authorised status match and retained full-DOM withdrawal checks. All six widths passed with the long name, 150-character subject, 10,000-code-point draft and typing: 390px history 132px, Send bottom 806.125px and anchor drift zero. No runtime, timing constant, assertion deadline, replay or retry changed.
- The next complete run was retained as a coverage-review diagnostic, rather than final streak evidence: 16/19 PASS in 657.523s, zero cancelled/skipped and complete independent cleanup. E/F failed when a newly connected device/tab did not report its expected visible state; N separately failed its existing post-application snapshot prerequisite before creating its raw source or starting isolation. O and the real 120-second freshness case passed again. The distinct N prerequisite failure was retained for further observation; the later passive reproduction below established the shared observer-boundary race. Independent review also identified four new-test proof gaps: A/B could accept provisional empty snapshots; G could mistake old disconnect grace for fresh reconnect authority; M observed unsubscribe requests without asserting released server indexes. These assertions are being strengthened before the next final sequence, with original checks retained.
- The E/F transport problem was independently reproduced against the actual Socket.IO adapter and `createPresenceActivity`, without network or database access. With a connected but non-writable transport, volatile visibility was discarded while publication returned success. After transport readiness, unchanged configuration and genuine activity produced zero visibility packets and one activity packet; the server could remain unaware of the visible source. Two permanent actual-adapter regressions failed before the narrow connected-only normal visibility emit fix and passed afterward; all 29 focused client tests and all 865 unit tests passed. Ordinary activity remains volatile, and offline/account-scope guards remain in place.
- The rebuilt candidate passed all eight affected browser scenarios A/B/E/F/G/M/N/O in 211.387s, with zero failed/cancelled/skipped and complete independent cleanup. E/F retained their polling-capable source transitions. A/B now prove actual post-permission negative results, G proves the exact new socket's fresh authority/visibility, and M proves both viewers release all server subscription/participant/dependency indexes. N passed its original prerequisite and separate typing proof with passive recovery diagnostics; the earlier distinct prerequisite timeout's cause was unconfirmed at that stage. O passed all six widths. This focused batch is additional evidence and does not count toward the required three complete final runs.
- The next complete rebuilt run passed 18/19 in 623.422s, with zero cancelled/skipped and complete cleanup. J alone timed out at the same snapshot prerequisite before any block mutation; N, responsive O, real elapsed freshness P and all remaining presence/fault cases passed. J recorded ten successful sync responses per member, no active/parsing work, and a bootstrap response followed by a linked empty successor. Review identified a legal observer/application race that can make the helper require an unnecessary additional request. That run did not capture its exact click marker; the subsequent passive reproduction below confirmed this race. All 57 run artifacts were retained under a distinct diagnostic label; this run is not final streak evidence.
- A passive J/N reproduction retained the original helper predicate and passed 1/2 in 75.107s. It confirmed the boundary race: N recorded request 9's full bootstrap before the click, the click completed at 47.036ms, real workspace summaries completed at 256.282/1261.535ms, and only linked empty request 10 followed at 1299.495ms. Filtering for two requests greater than 9 rejected this valid post-application sequence. J's different boundary produced 11/12 and passed. All responses were successful, no controlled fault had begun, and cleanup was complete. The ensuing correction controlled the next real response during setup and requested a full snapshot while it was held, preserving the two-new-response proof and original deadlines/state assertions.
- The shared setup helper now holds the exact next real sync response, deliberately requests a full snapshot while it is unavailable to the client, then releases its unchanged response. It retains the original two-new-linked-page condition, adds an explicit held-page/successor assertion, and preserves draft, filter, history and selection state. Every caller was audited as setup before its controlled fault. Focused J/N passed 2/2 in 46.466s with complete cleanup. Review also closed an intercepted-request failure cleanup gap: four actual-helper probes covered fetch rejection, non-200, fulfilment rejection and abort rejection, preserving the original error and proving bounded handler/gate/response/exact-route cleanup. All four passed in 165.188ms without browser, network or database access. Final lint and all type checks passed again; application code and build were unchanged.
- The first complete legacy recovery run passed 23/24 in 490.544s. Silent message recovery itself converged in 68,142.236ms with two successful sync requests, the same socket and no lifecycle/navigation/manual trigger. Its final all-outgoing-events counter nevertheless recorded one private packet, so the original assertion failed and the matrix stopped before typing. Cleanup and all 56 feature hashes remained clean/unchanged.
- A passive silent-loss reproduction retained that original counter and zero assertion, passed 0/1 in 99.515s with one failure, and identified the sole packet: a schema-valid own-account `presence:preference` renewal at 61,068.273ms, eligible true, sharing false, version 0. No messaging or public presence signal arrived. Actual recovery converged in 86,543.428ms with two successful sync requests and no socket/lifecycle/navigation/manual trigger. The legacy observer was corrected to separately validate only this authoritative, identity-bound own preference while retaining the original zero-other-signal assertion and every recovery check. Independent review, full lint and all three type checks passed. The complete corrected recovery and typing suites then passed 24/24 and 19/19 respectively. This standalone test correction leaves the final presence implementation, suite, shared helper and build unchanged; its final hash is recorded separately.

The corrected complete recovery suite passed 24/24 in 491.572s. Its silent-loss case converged in 67,793.678ms with two sync requests, maximum concurrency one, the same socket and zero nonallowed signals/manual/native/navigation/new-WebSocket triggers. One authoritative own-user/session preference renewal was separately validated at 61,546.883ms. The original 56-file feature manifest and the separate legacy-test hash were verified before/after; independent cleanup was complete.

The initial final-artifact verifier passed 9/10 checks; its custom executable-version parser matched a non-resource string instead of the Windows version resource. The ignored verifier now uses the standard read-only Windows file-version lookup, confirming the same Edge `159.0.4402.55` expected by every browser result. All 10 final artifact/document/repository checks then passed. The failed checker report was preserved; no application, test, expected-version or runtime-manifest change was involved.

No blanket retry, arbitrary timeout increase or weakened safeguarding assertion was introduced. Failed diagnostic executions remain recorded alongside their causal corrections.

## 24. Desktop and mobile screenshots using fictional accounts

All 17 captures below are byte-identical to the third complete final run on build `3G9URtyZTjhGnXug4PxLc`; the copy report records every SHA256. Accounts, names and content are fictional. Privacy captures contain only the setting region. Root reviewed the privacy/state captures and representative narrow/desktop direct and supervised views; an independent review opened all 17 images and found no material visual layout or privacy issue. Existing message timestamps in these images are unrelated to presence, which has no last-seen or activity timestamp.

| Privacy and state | Actual final capture |
| --- | --- |
| Sharing disabled | [Privacy off](images/ts-rt-010/privacy-disabled.png) |
| Sharing enabled and confirmed | [Privacy on](images/ts-rt-010/privacy-enabled.png) |
| Online | [Desktop Online](images/ts-rt-010/presence-online-desktop.png) |
| Away | [Desktop Away](images/ts-rt-010/presence-away-desktop.png) |
| Offline | [Desktop Offline](images/ts-rt-010/presence-offline-desktop.png) |

| Viewport width | Direct: long name, 150-character subject, 10,000-code-point draft and typing | Supervised: individual adult statuses, under-18 self absent |
| ---: | --- | --- |
| 320px | [Direct 320](images/ts-rt-010/presence-direct-320.png) | [Supervised 320](images/ts-rt-010/presence-supervised-320.png) |
| 375px | [Direct 375](images/ts-rt-010/presence-direct-375.png) | [Supervised 375](images/ts-rt-010/presence-supervised-375.png) |
| 390px | [Direct 390](images/ts-rt-010/presence-direct-390.png) | [Supervised 390](images/ts-rt-010/presence-supervised-390.png) |
| 768px | [Direct 768](images/ts-rt-010/presence-direct-768.png) | [Supervised 768](images/ts-rt-010/presence-supervised-768.png) |
| 1024px | [Direct 1024](images/ts-rt-010/presence-direct-1024.png) | [Supervised 1024](images/ts-rt-010/presence-supervised-1024.png) |
| 1440px | [Direct 1440](images/ts-rt-010/presence-direct-1440.png) | [Supervised 1440](images/ts-rt-010/presence-supervised-1440.png) |

Every final run retained focus, caret, selected URL and the visible history anchor. The direct 390px history measured 132px, with Send bottom 806.125px and anchor drift zero. Supervised 320/375/390px history measured 151.5px, also with Send bottom 806.125px. All six widths passed overflow, labels and interaction checks. These are browser measurements, not physical-device or formal screen-reader certification.

## 25. Manual verification instructions

Apply pending migrations and the narrow realtime grants to an approved local development database, preserve the normal environment, and use the guarded [fictional fixture](messaging.md#explicit-local-demonstration-accounts). Build web with the correct existing realtime origin. Sign in to independent student/tutor profiles: both default to no indicator. In the tutor's account Privacy section, enable sharing, wait for server confirmation and check Online in the student's direct inbox/header. The student need not opt in to view it.

Use two tutor sessions: hide one and keep the other active, then hide both beyond 30 seconds. Restore a tab and interact, leave both inactive for five minutes, and disconnect the final device beyond 15 seconds. Check Away/Online/Offline without timestamps or device counts. Briefly interrupt connectivity within grace; the receiving disconnected browser must hide its own unverified display and obtain a fresh snapshot afterward. Disable sharing and verify disappearance/persistence across login sessions. Conflicting settings changes should require refresh instead of silently enabling.

For supervision, use tutor, under-18 student and verified guardian. Enable the adults only; the student may view them but cannot enable personal sharing. Revoke required supervision through the existing trusted maintenance mechanism and require affected statuses to disappear; restore with a new valid relationship and fresh authority. Test block/unblock, inbox scrolling/search and long subjects/drafts. Confirm ordinary sending, typing, unread counts, drafts and recovery continue independently. Online describes general eligible application activity, not message attention or a read receipt.

## 26. Railway deployment requirements

This task performs no deployment. Apply additive migration 013 after the existing sequence and grant the current restricted realtime principal only:

```sql
GRANT SELECT ("userId", "shareOnlinePresence", version)
ON TABLE public.account_presence_preference TO your_existing_realtime_role;
```

Keep the existing policy/authentication/recovery grants and private credential separation. Deploy realtime first, verify `/ready`, the current listener subscription and both enabled preference triggers, then deploy web with its existing correct public realtime origin. Retain the web pre-deploy migration command, stable auth secret, one realtime replica and existing origins. No new production environment variable, service, dependency or paid infrastructure is required.

If the web application uses a restricted writer rather than the migration/table owner, also grant that existing web principal SELECT, INSERT and UPDATE on `public.account_presence_preference`; DELETE is unnecessary. The table has only the three preference columns and its guard derives the version. Existing user/session/profile and rate-limit permissions remain required. The normal owner-based web principal already has these rights. Do not give these write privileges to realtime or share the web credentials with it.

Verify existing accounts remain off, adults can opt in/out, under-18/unknown accounts cannot publish, and blocked/supervised access is current. Old realtime code ignores unknown presence requests and old web code ignores optional new events, preserving HTTP messaging during a mixed rollout. New code requires 013/read grants before readiness; do not deploy new web privacy APIs against the older schema.

## 27. Rollback procedure

Roll back application binaries while retaining migration 013, preference values and version markers. Older binaries can ignore the additive table and notification type; current activity disappears with process replacement and is never replayed. Avoid destructive down-migrations, account/data reset or preference deletion to undo this feature. Re-deployment requires the same narrow grants, enabled triggers and normal readiness/consent checks.

## 28. Outstanding risks and limitations

Presence is best effort and may be hidden under outages, overload or uncertain permissions. Current checks are snapshots; synchronous invalidation and bounded server/client leases complement each other and are not a serialisable activity-delivery guarantee. Process-local aggregation supports the existing single replica; multiple replicas require a deliberate shared transport/aggregation design, which this ticket does not introduce. Benchmarks do not establish Railway capacity. Browser emulation and automated accessibility semantics do not claim physical-device or formal screen-reader certification. All documented local automated acceptance criteria and final screenshot/resource checks passed. Production deployment, representative Railway traffic validation and formal assistive-technology certification were not performed.

## 29. Recommendation on readiness for TS-RT-011

The TS-RT-010 automated acceptance baseline is complete and ready for review. TS-RT-011 planning may proceed after review of this change, with the existing single-replica and deployment constraints preserved. TS-RT-011 is not implemented; no production migration or deployment was performed.
