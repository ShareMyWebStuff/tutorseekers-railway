# TS-CHAT-010A — Occupancy privacy, renewal and recovery corrections

This follow-up corrects room-occupancy metadata disclosure, lease renewal, positive-visibility recovery and participant-panel lifecycle on the existing `feature/ts-chat-010-room-occupancy-and-participants` branch and pull request. Its reviewed starting point is `d1579ba679993fab4debc059d789a4e30e13b090`. The [TS-CHAT-010 handover](ts-chat-010-handover.md) retains that ticket's historical evidence; its original renewal, shared action-budget and capacity descriptions are superseded by the corrections here.

The approved display-name projection, explicit default-off room-sharing consent, canonical room/admission policy, bilateral blocks, account deduplication, room-scoped identifiers and encrypted participant cursors remain in place. This correction adds no database migration, dependency, service, connection, browser polling loop or persistent presence data.

## Findings and reproduction evidence

### R12: hidden activity changed otherwise unchanged metadata

The original participant acknowledgement computed `validUntil` from the shared room cache. A blocked or non-sharing account joining could refresh that cache without changing the viewer's count, revision or roster, yet move the acknowledgement expiry. That exposed hidden activity through metadata. A hidden newcomer whose lookup timed out or exceeded candidate capacity could also make an unaffected viewer unavailable before their existing authority expired.

The initial independent deterministic privacy file contained 14 cases. Against the original implementation, **11 failed and three passed**: hidden-activity metadata equality, retained pagination semantics, newcomer timeout and candidate capacity exposed the defects; session expiry, room expiry and a held consent-withdrawal response already failed closed. These are defect-reproduction results, not final release validation. Randomised encrypted cursor bytes are intentionally excluded from byte equality; the same existing cursor must retain its authorised meaning.

Review identified two additional boundary cases. First, renewal anchored to the first room occupant would reveal whether an invisible occupant had established the room earlier. A paired deterministic case compares the same viewer entering with and without a private earlier occupant. Second, a replacement view with the same identity/session/admission fence could reuse an old cache grant after consent was withdrawn while its predecessor was absent. The direct replacement-view reproduction failed **0/1** before the correction. A companion case checks that immediately disconnecting the replacement cannot turn that stale grant into a grace proof.

### R13: publication timing postponed authority renewal

The earlier design coupled occupancy renewal to the room-permission check and last publication. A normal message around 20 seconds could move the next permission check beyond the original 45-second occupancy expiry. Similarly, a departure near 25 seconds could make the 30-second check consider the recent publication sufficient, leaving an old authority lease to expire. Message activity and participant changes must not postpone renewal of an otherwise unchanged authorised view.

### R14: a positive visibility request could be silently lost

Subscription, participant paging and positive visibility previously shared one action bucket. Rapid panel/page activity could exhaust it just as the room became visible. With no typed acknowledgement or bounded retry, the client could remain unavailable until another user action even though the room subscription and messages remained healthy. Hidden visibility must always be processed immediately, including during rate limiting.

### R15: open-state and shutdown boundaries

The participant trigger must use whether the panel is expanded, including its loading state, to decide whether a click closes it. Roster availability alone cannot represent the user's open/close intent. The browser helper now waits for the visible trigger's `aria-expanded` and the authorised roster population together, so a legitimate renewal/loading transition cannot accidentally toggle an already-open panel closed.

Shutdown investigation identified upgraded TCP connections waiting for an unacknowledged WebSocket close handshake. Engine.IO/application occupancy counters can already be zero while such a connection remains alive; those counters alone cannot establish teardown completion. The service tracks its own upgraded connections and destroys them after namespace/background shutdown begins, avoiding the transport's longer close-handshake wait. One idempotent shutdown promise invokes every independent resource stop even if another fails. The existing shared cleanup deadline bounds network/background/database completion and reports failure; zero occupancy is not an exemption. Actual shutdown measurements and repeated browser outcomes belong in the release evidence below.

## Corrected authority and privacy model

The room snapshot is shared authority data, while a viewer's published lease belongs to that exact live view. Updating the shared cache is not permission to extend every viewer's observable expiry. A view retains its pinned expiry between legitimate renewal, its own accepted resynchronisation and authority/security boundaries. Counts, revision, sharing choice, participant ordering, existing cursor meaning and unsolicited availability/events remain stable across unrelated blocked or non-sharing activity.

Renewal uses fixed wall-clock **30-second boundaries**, independent of first arrival, last message or last occupancy publication. A room occupies one entry in the existing indexed expiry queue. A due boundary requests one bounded shared authority lookup for the room's current candidates; no per-viewer query or JavaScript interval is added. A successful lookup may renew unchanged views without changing their revisions. Viewer leases remain at most **45 seconds** and cannot exceed the snapshot's freshness, room expiry, authenticated session expiry or current source limits. Slow results use authority freshness measured from lookup start, not completion. Failure cannot mint extra time from an old snapshot: stale data is concealed when its existing lease expires.

An opportunistic new-source lookup that times out or reaches capacity preserves an unaffected viewer's still-current authority until its existing deadline. Unknown newcomers remain unavailable. The service does not publish a truncated candidate population as a complete new snapshot. Explicit security invalidation and an unhealthy authority listener still fence protected information rather than treating it as a harmless cache miss.

Each fresh lookup captures the exact current per-view stamp objects and candidate admission keys. Only those still-current views can become authorised by the returned grants. A replacement, re-shown or newly arrived source cannot inherit an old identity/session cache grant; hide clears its binding. Both participant publication and disconnect-grace creation require that binding. Epoch, source and admission checks fence held results after consent, membership, session, owner, account or room authority changes.

Preference changes retire the subject's grants and exact-view bindings across sessions; session invalidation retires only the affected session, preserving another valid tab's contribution. These operations increment the room work epoch, remove matching grace proofs, recompute filtered deltas and force one shared fresh batch while retaining unaffected proof/lease deadlines. Generic account invalidation uses the same retirement, except related owner-dependency rooms receive full invalidation. Room/lifecycle and global-listener changes clear the entire affected cache, bindings and grace proofs immediately.

Unexpected transport loss retains the existing maximum **7.5-second** grace, further capped by current authority, session and room limits. Explicit hide, navigation, consent withdrawal and security removal receive no grace. Expiry, work and renewal share the existing bounded queue/timer machinery; disposal removes pending scheduling and proofs. Room occupancy remains independent of durable membership, HTTP messaging and private-message presence.

## Visibility acknowledgement and client recovery

`chat:room:occupancy-visibility` keeps its strict `{roomId, subscriptionId, visible}` input and adds an optional, backwards-compatible typed acknowledgement. Success confirms the exact room, subscription and accepted visibility. Rejections use `INVALID_INPUT`, `NOT_AVAILABLE`, `UNAVAILABLE`, or `RATE_LIMITED`; the latter carries bounded `retryAfterMs` from **1 to 2,000 ms**. Existing occupancy-summary and participant-page contracts are unchanged.

Positive visibility has a dedicated **four-action burst**, replenishing one token per two seconds. The existing subscription/participant-page bucket keeps its **12-action burst** and existing refill rate. Hides bypass positive-visibility rate admission and take effect immediately.

The client keeps one visibility acknowledgement in flight, the latest visibility intent and at most one retry timer, with at most **six attempts** and a **five-second acknowledgement timeout**. Only the matching current-operation typed acknowledgement can complete visibility recovery; account/source/subscription/generation guards reject late work. Occupancy summaries still pass their existing scope, revision-floor and lease checks, but cannot cancel the latest positive-intent retry. An old summary from an earlier visibility phase therefore cannot strand a newly visible room after rate limiting. Emitting a positive packet is never treated as proof of acceptance. Hidden/BFCache, reconnect, account/scope change and disposal cancel obsolete positive work; no retry may resurrect a concealed source.

The participant panel preserves explicit expanded state while loading, and closing removes its DOM without remounting the conversation. Message history, scroll position, drafts, rejected copies and unknown-send recovery remain owned by the existing conversation workspace. Occupancy-only recovery does not retrieve message history or send authored text.

## Deployment and operational boundaries

Deploy the updated realtime service before the updated web client so visibility acknowledgements are available when the client begins using them. The acknowledgement remains optional for older clients. A newer client facing an older server can receive independently validated scoped summaries, but only a matching acknowledgement completes the latest visibility intent; retries stay bounded. A provider without the acknowledgement capability leaves occupancy unavailable without scheduling recovery. Neither path infers visibility acceptance from a local packet emission.

Retain migration 026, existing restricted grants, exact origin allowlist, same-database authority listener and a **single realtime replica**. This correction requires no new SQL, environment variable or dependency. Process-local occupancy and cursor secrets still cannot provide a global roster across independent replicas. Restarting realtime discards ephemeral occupancy only.

Use fictional accounts and the existing owned disposable fixtures for verification. Do not include account labels, tickets, cookies, credentials or raw participant data in committed artefacts. Generated logs, screenshots and measurement files belong under ignored `dist` paths.

## Current validation and release evidence

All results below were executed for TS-CHAT-010A on the reviewed starting point plus these corrections. Node 24, installed Chromium 159 and an owned PostgreSQL 17/PostGIS container were used. The database was restricted to two CPUs/512MiB; all fixtures were isolated. No production resources or real member data were used.

| Release check | Result | Exit | Wall time |
| --- | --- | ---: | ---: |
| Full suite after the native-verification barrier: `npm test -- --test-concurrency=2` | 2,027 passed, 0 failed, 0 skipped | 0 | 74.425s |
| Six affected PostgreSQL files (exact command in ledger) | 75 passed, 0 failed, 0 skipped | 0 | 111.653s |
| `npm run chat:typecheck` | PASS | 0 | 41.255s |
| `npm run realtime:typecheck` | PASS, production and test projects | 0 | 24.116s |
| `npm run realtime:client:typecheck` after final compatibility fix | PASS | 0 | 12.792s |
| `npm run lint` plus changed-path lint after final compatibility fix | PASS | 0 | 69.610s /9.109s |
| `npm run build` | PASS | 0 | 44.495s |
| `npm run realtime:build` | PASS | 0 | 7.499s |
| `npm run chat:test:live` | 12 passed, 0 failed, 0 skipped | 0 | 66.364s |

The full suite includes occupancy, room messaging, private presence, read receipts, authentication and the new corrective regressions. Affected PostgreSQL files cover room occupancy, live room messaging, private presence, account privacy, receipts and migration026/privacy independence. The R12/R13 server and independent privacy files contain33 and 18 passing cases. R14 includes17 client recovery cases, four coupled server/client-manager cases, strict contract/auth-scope cases and a real Socket.IO lost-ACK test completing in5,014ms on the same socket. R15 includes16 focused shutdown/fixture cases. Counts overlap the full suite and must not be added together as unique coverage.

Initial full-suite validation was not green: a wrapper forced NODE_ENV=test, under which Better Auth's auth-origin test returned200 rather than403; three unchanged message-recovery tests also detected an extra visibility retry timer on providers with no ACK capability. The wrapper now follows the suite's normal environment, and unsupported providers stay unavailable without retries. The isolated auth file passed29/29, the affected recovery/UI group passed44/44 with unchanged assertions, then the full suite passed2,026/2,026. Test-runner concurrency was bounded using its supported option; production admission limits and test timing assertions were not raised. Earlier before-fix reproductions and transient development failures are recorded separately in the ledgers below.

### Three consecutive occupancy browser executions

Every row is a fresh fixture schema, browser/session set and service instance with the same final production build. No failed run was retried or excluded from this consecutive sequence. Each completed all seven functional scenarios, all four cohorts, confirmed revocation, the top-level assertions, full fixture teardown and natural process exit.

| Run /exact command | Passed | Failed | Skipped | Exit | Wall time | Restart /final realtime shutdown |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1: `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 53.766s | 9.91 /3.56ms |
| 2: `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 49.148s | 22.92 /3.39ms |
| 3: `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 48.868s | 22.91 /3.63ms |

All runs report zero duplicate participants, occupancy-only history requests, JavaScript errors, retained subscriptions, grace entries, occupancy timers, queued or active occupancy work. Both measured service shutdowns in each run finish with zero Socket.IO sockets, Engine.IO transports, authority work and listener connections. The5s production deadline remains unchanged. Responsive checks exercised320/375/390/768/1024/1440px, Escape/focus, draft/reading-position preservation and ordered messages; current320px and1440px screenshots were visually inspected and remain ignored.

## Performance and resource evidence

The table compares the original010 handover's observations with all three newly executed010A runs. Each cohort uses three rendering browsers and up to47 additional authenticated sockets, not50 rendering browsers. Durable membership is fixed at50 before measurement.

| Accounts /displayed roster | Original010 ms | 010A run1 /run2 /run3 ms | Occupancy lookups (old →new) | Permission lookups | Outgoing occupancy events (old →new range) |
| --- | ---: | --- | --- | ---: | --- |
| 3 /3 | 255.79 | 211.47 /222.19 /227.10 | 0 →0 | 0 | 0 →0 |
| 10 /10 | 297.11 | 284.76 /277.24 /278.73 | 1 →1 | 7 | 10 →10 |
| 25 /25 | 342.48 | 330.87 /332.01 /348.76 | 1 →1 | 15 | 25 →25 |
| 50 /50 | 575.59 | 503.93 /534.45 /506.06 | 4 →3–4 | 25 | 184 →136–184 |

Every healthy cohort has zero duplicate rows, participant failures, visibility rejections/rate-limits, visibility recovery attempts, occupancy-only history requests, unexpected PostgreSQL notifications and durable presence-row changes. No additional socket is created by occupancy. Maximum active occupancy work and pending room work were each1, below their4/1,000 bounds; the occupied room retained one shared renewal timer, and pending/active work and grace entries were0 after settling. Database connections were3 at the initial cohort and at most5 thereafter: pool limit4 plus one listener. Participant-page requests were3/10/25/56–59 for the four cohorts, including explicitly requested peer pages and coalesced refreshes of the three open browser lists. Rosters are sent only in requested bounded ACKs, never full-room broadcasts.

The full functional flows also intentionally exercise denial and invalidation. Across runs1/2/3, participant ACKs were136/138/134 requests,132/133/129 accepted, two NOT_AVAILABLE denials in each, two STALE responses in each, and0/1/1 RATE_LIMITED responses. These protocol responses were outside the healthy workload windows; all functional assertions subsequently passed without a test-level retry. Visibility protocol metrics across both service instances were125 requests each (71 positive/54 negative),24 typed acknowledgements all accepted, and zero rate limits/recovery attempts in this healthy browser flow. Deterministic R14 tests separately exhaust admission and prove automatic recovery after the actual server-provided2s bound and with sustained page demand; the real-wire test covers a lost5s ACK. These browser runs do not claim to have forced visibility throttling.

Long deterministic validation covers225 virtual seconds, five45s lease cycles, with exactly eight shared snapshots (initial plus seven calendar renewals), despite ordinary messages and participant churn. This supplies the renewal that the old implementation could miss. There is one indexed room renewal record, bounded per-view proof/lease metadata, and a positive-only per-source bucket; no per-viewer SQL or interval was added.

Memory deltas include the test runner and embedded realtime service, exclude browser/Next processes, and vary with garbage collection. Current50-account heap deltas were+26,466,296 /+4,416,192 /+23,382,728 bytes; RSS deltas were+14,303,232 /+8,560,640 /+11,972,608 bytes, against the old single observation of+4,353,192 /+13,168,640 bytes. The varying transient allocations and GC do not isolate production memory use or establish a leak. No production capacity, percentile-latency or memory-budget claim is made.

### Controlled resource cleanup

Cleanup verified zero remaining client backends, fixture schemas and temporary roles in all three owned test databases. The exact labelled010A container was stopped once; its anonymous volume disappeared. The cached image and all five original containers retained their recorded identity, running/start state and resource settings. Ports64891/3100/3101/3102 were free. No database operation occurred after the owned container stopped. Browser runs and existing-live regression all terminated successfully, including cleanup.

## Source control and delivery

The first corrective CI run ([50323968069](https://github.com/ShareMyWebStuff/tutorseekers-railway/actions/runs/50323968069)) passed the entire database/smoke job but failed two of2,026 application tests (2,024 passed, zero skipped). Both failures were the same existing fixture assertion that initial authorised workspace verification had completed. A fixed30-turn JavaScript flush could finish before the native WebCrypto worker completed the real session-scope digest. The fixture now tracks and awaits the unchanged real digest promises inside React act; its fake clock and interactions share that completion barrier. The fixed-turn DOM polling loop is removed. A controlled delayed-real-SHA256 case checks that the barrier waits and preserves the actual digest bytes. All existing security, reading-position, pacing and timer assertions are unchanged.

Focused post-fix validation passed 23/23 twice (40.431s before a control-only cleanup; final 39.783s), with zero failures/skips. Chat typecheck and file lint passed. A fresh complete suite then passed **2,027/2,027**, zero failures/skips, exit 0 in **74.425s**. Only this unit-fixture file and this release record changed after the three consecutive browser passes; production and browser implementation sources remained frozen. Final CI outcomes are recorded in the delivery report and PR.

| CI-follow-up executed command | Pass | Fail | Skip | Exit | Duration |
| --- | ---: | ---: | ---: | ---: | --- |
| `node --import tsx --test tests/chat-review-reconciliation-ui.test.ts` before control-only cleanup | 23 | 0 | 0 | 0 | 40.431s runner |
| `node --import tsx --test tests/chat-review-reconciliation-ui.test.ts` final confirmation | 23 | 0 | 0 | 0 | 39.783s runner |
| `npx tsc -p tsconfig.chat.json` | — | — | — | 0 | not retained |
| `npx eslint tests/chat-review-reconciliation-ui.test.ts` | — | — | — | 0 | 6.559s tool |
| `npm test -- --test-concurrency=2` with the native-verification barrier | 2,027 | 0 | 0 | 0 | 74.425s wall |

Reviewed baseline: `d1579ba679993fab4debc059d789a4e30e13b090`. Continue `feature/ts-chat-010-room-occupancy-and-participants` and update [existing PR5](https://github.com/ShareMyWebStuff/tutorseekers-railway/pull/5) by normal commit/push. The final delivery report and PR identify the exact corrective head SHA, remote equality, CI outcomes and working-tree status. No replacement branch/PR, history rewrite, merge or deployment is part of this ticket.

Remaining boundaries: one realtime replica; controlled local workloads rather than production load; runtime membership/consent/security fences always take precedence over metadata stability. The supported ACK protocol should reach realtime before web. All required local release checks are complete; independent senior review remains required before merge approval.

## Complete executed validation command ledger

Root commands below come from retained command metadata and test outputs; durations are wall time. A dash is not applicable, not a skipped test. Earlier agent checks use their stated runner/tool timing and explicitly mark unretained development details rather than reconstructing them. Read-only inspection, resource setup and Git operations are excluded from test counts. No passed result is substituted from010.


| Label | Executed command | Pass | Fail | Skip | Exit | Seconds |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| auth-normal-env | `node --import tsx --test tests/auth.test.ts` | 29 | 0 | 0 | 0 | 5.442 |
| final-affected-postgres | `node --import tsx --test --test-concurrency=1 tests/integration/realtime-room-occupancy.test.ts tests/integration/realtime-room-messaging.test.ts tests/integration/realtime-presence.test.ts tests/integration/messaging-account-privacy.test.ts tests/integration/messaging-receipts.test.ts tests/integration/chat-occupancy-privacy.test.ts` | 75 | 0 | 0 | 0 | 111.653 |
| final-all-unit-normal | `npm test -- --test-concurrency=2` | 2026 | 0 | 0 | 0 | 89.173 |
| final-all-unit | `npm test` | 2021 | 4 | 0 | 1 | 131.804 |
| final-chat-types | `npm run chat:typecheck` | — | — | — | 0 | 41.255 |
| final-client-types-corrected | `npm run realtime:client:typecheck` | — | — | — | 0 | 12.792 |
| final-client-types | `npm run realtime:client:typecheck` | — | — | — | 0 | 29.753 |
| final-corrected-lint | `npm run lint -- src/components/chat-messages/room-visibility-synchronizer.ts src/components/chat-messages/use-room-occupancy.ts src/components/realtime/realtime-bindings.tsx tests/chat-occupancy-visibility.test.ts` | — | — | — | 0 | 9.109 |
| final-existing-live-browser | `npm run chat:test:live` | 12 | 0 | 0 | 0 | 66.364 |
| final-lint | `npm run lint` | — | — | — | 0 | 69.61 |
| final-realtime-build | `npm run realtime:build` | — | — | — | 0 | 7.499 |
| final-realtime-types | `npm run realtime:typecheck` | — | — | — | 0 | 24.116 |
| final-web-build | `npm run build` | — | — | — | 0 | 44.495 |
| focused-root-types | `npm run realtime:client:typecheck` | — | — | — | 0 | 8.288 |
| messaging-capability-regression | `node --import tsx --test tests/chat-review-reconciliation-ui.test.ts tests/chat-occupancy-visibility.test.ts tests/chat-occupancy-ui-react.test.ts` | 44 | 0 | 0 | 0 | 37.518 |
| occupancy-browser-1 | `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 53.766 |
| occupancy-browser-2 | `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 49.148 |
| occupancy-browser-3 | `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 48.868 |
| r14-after-first | `node --import tsx --test tests/chat-occupancy-visibility.test.ts tests/chat-occupancy-client.test.ts` | 16 | 0 | 0 | 0 | 0.532 |
| r14-before | `node --import tsx --test tests/chat-occupancy-visibility.test.ts` | 0 | 1 | 0 | 1 | 0.447 |
| r14-client-lifecycle | `node --import tsx --test tests/chat-occupancy-visibility.test.ts` | 16 | 0 | 0 | 0 | 0.496 |
| r14-final-focused | `node --import tsx --test tests/chat-occupancy-visibility.test.ts tests/realtime-room-visibility.test.ts tests/realtime-client-room-occupancy.test.ts tests/chat-occupancy-contracts.test.ts` | 32 | 0 | 0 | 0 | 0.848 |
| r14-no-emit-proof | `node --import tsx --test tests/chat-occupancy-visibility.test.ts tests/chat-occupancy-client.test.ts tests/chat-occupancy-ui-react.test.ts` | 22 | 0 | 0 | 0 | 8.665 |
| r14-real-ack-timeout | `node --import tsx --test tests/realtime-client-room-visibility-wire.test.ts` | 1 | 0 | 0 | 0 | 5.747 |
| r14-server-recovery | `node --import tsx --test tests/realtime-room-visibility.test.ts` | 4 | 0 | 0 | 0 | 0.799 |
| r14-wire-and-scope | `node --import tsx --test tests/chat-occupancy-contracts.test.ts tests/realtime-client-room-occupancy.test.ts` | 12 | 0 | 0 | 0 | 0.626 |


### TS-CHAT-010A server agent validation ledger

This ledger contains every automated validation command executed by the server agent during TS-CHAT-010A. Commands were run in `D:\projects\railway\tutorseekers-railway`. Read-only source inspection is excluded. These are completed historical executions; no checks were rerun to produce this ledger.

For Node test commands, durations below are the runner's reported `duration_ms`. For type/lint commands, durations are the execution tool's elapsed wall time. A dash means a test count is not applicable.

| Run | Command | Passed | Failed | Skipped | Exit | Duration |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | `node --import tsx --test --test-name-pattern "R12 hidden arrival\|R13 an idle\|R13 a T25" tests/realtime-room-occupancy.test.ts` | 0 | 3 | 0 | 1 | 525.1059 ms |
| 2 | `node --import tsx --test --test-name-pattern "R12 hidden arrival\|R13 an idle\|R13 a T25" tests/realtime-room-occupancy.test.ts` | 3 | 0 | 0 | 0 | 487.4284 ms |
| 3 | `node --import tsx --test tests/realtime-room-occupancy.test.ts` | 19 | 4 | 0 | 1 | 953.938 ms |
| 4 | `npx tsc --noEmit -p realtime/tsconfig.json` | — | — | — | 1 | 3.976212 s |
| 5 | `node --import tsx --test tests/realtime-room-occupancy.test.ts` | 23 | 0 | 0 | 0 | 1211.2606 ms |
| 6 | `node --import tsx --test tests/realtime-room-occupancy.test.ts tests/realtime-room-occupancy-privacy.test.ts` | 40 | 0 | 0 | 0 | 1751.0334 ms |
| 7 | `node --import tsx --test --test-name-pattern "R12 targeted consent" tests/realtime-room-occupancy.test.ts` | 0 | 1 | 0 | 1 | 466.1408 ms |
| 8 | `node --import tsx --test --test-name-pattern "R12 targeted consent\|consent withdrawal, session" tests/realtime-room-occupancy.test.ts` | 2 | 0 | 0 | 0 | 578.768 ms |
| 9 | `node --import tsx --test tests/realtime-room-occupancy.test.ts tests/realtime-room-occupancy-privacy.test.ts` | 50 | 0 | 0 | 0 | 1472.0878 ms |
| 10 | `npx tsc --noEmit -p realtime/tsconfig.json` | — | — | — | 0 | 4.1303221 s |
| 11 | `npx eslint realtime/src/messaging/room-occupancy.ts realtime/src/messaging/room-manager.ts tests/realtime-room-occupancy.test.ts` | — | — | — | 0 | 6.6356274 s |
| 12 | `node --import tsx --test tests/realtime-room-messaging.test.ts` | 19 | 0 | 0 | 0 | 2847.652 ms |

The literal `|` characters in test-name patterns are escaped only for Markdown table rendering. The exact shell commands are reproduced below without Markdown table escapes.

## Exact patterned commands

Runs 1 and 2:

```powershell
node --import tsx --test --test-name-pattern "R12 hidden arrival|R13 an idle|R13 a T25" tests/realtime-room-occupancy.test.ts
```

Run 7:

```powershell
node --import tsx --test --test-name-pattern "R12 targeted consent" tests/realtime-room-occupancy.test.ts
```

Run 8:

```powershell
node --import tsx --test --test-name-pattern "R12 targeted consent|consent withdrawal, session" tests/realtime-room-occupancy.test.ts
```

## Execution context and failure resolution

- **Run 1:** Before the server corrections, all three defect reproductions failed. A blocked arrival changed only the requesting viewer's participant acknowledgement expiry; an idle viewer's lease expired; a T25 participant departure prevented the needed T30 renewal.
- **Run 2:** The same three reproductions passed after pinned viewer leases and fixed wall-clock room renewal were introduced.
- **Run 3:** Four existing assertions expected zero timers while an authorised viewer remained active. The new independent renewal requires one shared active-room timer. Assertions were changed to require that single bounded timer and to retain zero-timer checks after disposal. No behavioural privacy or count assertion was removed.
- **Run 4:** The intermediate realtime typecheck reported two `Duplex` versus `Socket` errors in `realtime/src/server.ts`, at `(87,29)` and `(88,63)`, while the separate R15 shutdown correction was being implemented. Run 10 subsequently passed the same production realtime project.
- **Run 5:** All 23 tests in the then-current main server occupancy file passed after those scheduling assertions were updated.
- **Run 6:** Both server and independent privacy files passed after exact-view snapshot binding prevented a replacement view or disconnect proof from reusing old consent.
- **Run 7:** A newly added before-fix reproduction failed because a blocked user's preference invalidation changed an unaffected viewer's successful participant acknowledgement to `UNAVAILABLE`.
- **Run 8:** The targeted-consent reproduction and existing consent/session/grace test passed after subject-specific retirement replaced blanket room invalidation for those changes.
- **Run 9:** The final combined execution contained 33 main server cases and 17 independent privacy cases. It covered five complete 45-second lease cycles, frequent unchanged checks, an actual T20 permission check, a T25 departure, staggered viewers/churn, slow success, renewal failure, room/session expiry and targeted invalidation. The healthy 225-second virtual workload used eight shared occupancy snapshots: one initial snapshot plus seven calendar-boundary renewals.
- **Runs 10–12:** The production realtime typecheck, changed-file ESLint and all 19 existing room messaging tests passed after the owned server source was frozen.

## Scope

The server agent did not run database integration commands, browser suites, production builds, the complete repository suite or Git mutation commands during this corrective ticket. Those executions belong to the root agent's result manifest. The independent privacy agent later added and ran an eighteenth privacy case; that separate execution is not included in this server agent's counts.

No test command reported skipped tests, and no conditional skips were introduced by this agent.


### TS-CHAT-010A privacy agent validation ledger

Agent: `/root/reliability_lifecycle`. This ledger records this agent's own scoped validation, without rerunning any command. It excludes root/server-owner runs and earlier tickets. Unknown or unretained values are explicitly identified rather than inferred.

## Executed validation

| Command | Result | Exit | Counts | Duration retained |
| --- | --- | --- | --- | --- |
| `node --import tsx --test tests/realtime-room-occupancy-privacy.test.ts` (initial fixture-development invocation) | Failed; the held-consent test also had an agent-authored promise/fixture sequencing error, corrected before the accepted baseline | Nonzero; exact numeric output not retained | Exact counts not retained | Not retained |
| `node --import tsx --test tests/realtime-room-occupancy-privacy.test.ts` (corrected before-fix baseline, original 14 cases) | Expected defect reproduction | `1` | 14 tests: 3 pass, 11 fail; no skip reported | Exact duration not retained; approximately one second was observed, unsuitable as a precise measurement |
| `npx eslint tests/realtime-room-occupancy-privacy.test.ts` (before-fix test file) | PASS | `0` | No warnings/errors | Not retained |
| Targeted `node --import tsx --test` replacement-view consent reproduction against `tests/realtime-room-occupancy-privacy.test.ts` | Expected defect reproduction: an old cache grant could resurrect consent after explicit departure/replacement | `1` | 1 selected test: 0 pass, 1 fail | Approximately 0.41 seconds observed; exact duration and test-name filter spelling were not retained |
| `node --import tsx --test tests/realtime-room-occupancy-privacy.test.ts` (independent final post-freeze run, including added direct account invalidation case) | PASS | `0` | 18 tests: 18 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo | Node runner `duration_ms=723.185`; exec wall time `0.8839376 s` |
| `npx eslint tests/realtime-room-occupancy-privacy.test.ts` (final 18-case file) | PASS | `0` | No warnings/errors | Exec wall time `5.6130457 s` |
| `git -c safe.directory=D:/projects/railway/tutorseekers-railway -c core.safecrlf=false diff --check` (after final test additions) | PASS | `0` | No whitespace errors | Exec wall time `0.1655178 s` |
| `git -c safe.directory=D:/projects/railway/tutorseekers-railway -c core.safecrlf=false diff --check` (after final architecture/R15 documentation changes) | PASS | `0` | No whitespace errors | Exec wall time `0.3862398 s` |

The exact single-test name filter and first fixture-development invocation counts were not retained across context compaction; they must not be presented as precisely reconstructed command-line evidence. The corrected 14-case baseline and final 18-case run are the relevant before/after comparison. No database, browser, build, full-suite or Git-write command was executed by this agent for TS-CHAT-010A.

## Independent final privacy coverage

The final 18 passing cases cover blocked/reverse-blocked/non-sharing arrivals and departures; hidden reconnect/visibility; unrelated shared-cache refresh; existing encrypted pagination meaning; newcomer timeout/capacity; session and room expiry caps; a held consent-withdrawal response; observer-independent fixed-grid renewal phase; stale consent after a replacement view and replacement disconnect grace; and direct blocked-account eligibility invalidation. The last case requires immediate subject denial plus exact unaffected-viewer ACK equality and unchanged event count before and after fresh policy lookup.

The final source review found no remaining blocking R12/R13 defect. It checked pinned view leases, lookup-start freshness, fixed-grid scheduling, exact stamp authorization/grace binding, targeted user/session retirement, owner/room/listener invalidation, expiry and bounded disposal. This is scoped review evidence, not a claim of exhaustive correctness or production capacity.


### R15 agent validation ledger — 18 December 2026

All commands below were already executed in `D:\projects\railway\tutorseekers-railway`. This ledger was assembled from recorded tool outputs without reexecution. The agent did not run PostgreSQL integration tests, browser suites, builds, the full unit suite, or Git mutations. Root owns those final results.

## Baseline reproduction

Command: `node --import tsx --test tests/realtime-shutdown-regression.test.ts`

1. Initial harness attempt: exit 1, one failed test, `Invalid namespace`. The test constructed its Socket.IO client before the final URI was known, then changed its manager URI. This was a fixture mistake, not a production reproduction. Corrected before proceeding. Exact duration was not retained in the available transcript.
2. Valid pre-fix baseline: exit 1, one test, zero passes, one failure, zero skips. Actual Node HTTP server, authenticated Socket.IO WebSocket peer, idle HTTP keepalive, and a successfully upgraded raw Engine.IO WebSocket peer that never replies to the WebSocket close handshake. Injected deadline 1,000 ms; the unchanged production default is 5,000 ms. Failed with `Realtime shutdown exceeded its time limit.` and a `shutdown_timeout` log. Recorded test time was approximately 1,062 ms and command duration approximately 1.84 seconds. No runtime patch had been made.

## Focused post-fix unit checks

Each run used this exact command:

```text
node --import tsx --test tests/realtime-shutdown-regression.test.ts tests/realtime-server.test.ts tests/realtime-notification-server.test.ts tests/browser-cleanup.test.ts
```

| Run | Exit | Tests | Passed | Failed | Skipped | Runner duration |
| --- | --- | --- | --- | --- | --- | --- |
| Initial runtime fix | 0 | 13 | 13 | 0 | 0 | 1,619.758 ms |
| Added explicit independence and partial-start regressions | 0 | 16 | 16 | 0 | 0 | 1,155.0534 ms |
| Final focused run before freeze | 0 | 16 | 16 | 0 | 0 | 1,480.2592 ms |

The actual upgraded-peer/keepalive regression completed in 87.6742 ms, 56.5336 ms, and 88.2074 ms respectively. The final 16 tests include the original stalled HTTP, database and listener cases, which still reject on their injected deadlines; their `shutdown_timeout` logs are expected passing-test evidence. The forced-step failure regression also intentionally logs `forced_cleanup_failed`, verifies later force steps ran, and retains the deadline rejection. No skips or cancellations occurred.

The new tests also verify one shared close promise, idempotence after success and failure, every independent normal cleanup step despite a synchronous stop exception, close while startup is pending, and subsequent forced cleanup despite an earlier force exception.

## Type and lint checks

| Command | Result | Recorded timing |
| --- | --- | --- |
| `npx tsc --noEmit -p realtime/tsconfig.test.json` — initial attempt | Exit 1: two errors because Node's HTTP upgrade stream is typed `Duplex`, while the new set was initially typed `Socket`. Corrected to `Set<Duplex>`. | Tool-reported 8.9256821 s |
| `npx tsc -p tsconfig.chat.json` — initial attempt | Exit 1: the same two `Duplex`/`Socket` errors, from the pre-correction source. | Full command duration not retained; it yielded while running |
| `npx tsc --noEmit -p realtime/tsconfig.test.json` — final | Exit 0, no diagnostics. | Tool-reported 7.8768481 s |
| `npx tsc -p tsconfig.chat.json` — final | Exit 0, no diagnostics. | Full command duration not retained; it yielded while running |

Exact changed-file lint command for all three executions:

```text
npx eslint realtime/src/server.ts tests/realtime-shutdown-regression.test.ts tests/browser/chat-live-browser-fixture.ts tests/browser/chat-occupancy-browser.test.ts tests/browser/chat-occupancy-browser-performance.ts
```

1. Initial lint: exit 1, three `prefer-const` errors in the new regression fixture. Fixed by using scoped constants and resource cleanup hooks. Tool-reported duration 8.3968359 seconds.
2. Post-correction lint: exit 0, no diagnostics. Tool-reported duration 7.3355897 seconds.
3. Final pre-freeze lint after aggregate metric naming correction: exit 0, no diagnostics. Tool-reported duration 6.0456398 seconds.

## Runtime and harness changes verified

The server tracks owned upgraded TCP streams and terminates them after application disconnect begins, so a peer's WebSocket close handshake cannot retain the HTTP listener. Ordinary stalled HTTP/database/listener cleanup remains subject to the original bounded deadline. All independent normal and forced cleanup steps are attempted; errors remain observable.

Both participant-roster opening helpers now consult trigger `aria-expanded`, then still require a visible, exact-size roster and retain count, uniqueness and ordering assertions. They no longer toggle an already expanded panel just because a replacement page is temporarily absent.

The browser fixture observes actual public participant/visibility requests and ACK status codes without resetting budgets. Aggregate recovery means a positive same-subscription request after a real `RATE_LIMITED` ACK and its later accepted ACK; the metric does not claim a particular timer cause. Workloads include page failures, visibility admission/recovery, queue/grace/timer counts, and real service shutdown measurements. The scenario explicitly awaits its final service close, and teardown independently reuses that same close promise while still attempting the remaining cleanup steps.

Final full-suite, PostgreSQL and three fresh complete browser results must be taken from root's separate ledger and measurement artifacts.
