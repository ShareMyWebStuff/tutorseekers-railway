# TS-CHAT-001A — Room permission and database integrity corrections

**Complete: all 45 acceptance criteria pass.** Final evidence covers four original red/green regressions, 1,348 unique unit records, 500 unique PostgreSQL records, three 126-unit/164-PG chat rounds, all nine browser aliases (193 records), types/lint/both builds and measured bounded contention. Exact source/evidence and limitations follow.

The [current architecture guide](chat-rooms.md) describes the implemented correction. The [TS-CHAT-001 handover](ts-chat-001-handover.md) remains historical evidence with only a corrective-reference note added.

## 1. Executive summary

The correction isolates individual blocking from room-wide availability, filters blocked authors before page limits, persists independent historical moderation authority, reserves voluntary departure for the affected member and fixes SQL NULL draft admission. Read cursors retain shared room locks and serialize on their own member row; structural writes remain exclusive. Six-field management and self-departure projections permit fresh CAS without granting content access.

Four correct-behaviour regressions failed before production changes and pass after correction. Final validation passed 1,348 unique unit records, 500 unique PostgreSQL records, three consecutive 126-unit/164-PG chat rounds, all nine browser aliases (193 records), scoped/global types, lint, both production builds, 77 query plans and five bounded contention cohorts. No scoped P0/P1/P2 remains open after independent review. No public UI/API, live group delivery or new infrastructure was added.

## 2. Starting Git commit

Starting commit: `057c63ca91eee6093863373d4c87418a32428661`, branch `main`, matching the reviewed baseline. The tracked tree was clean and the latest migration was `017_chat_room_foundations.sql`; migration `018` was not yet present. No branch switch, commit, remote push or deployment is part of this work. Normal local accounts/databases, including Peter and Dave, remain outside disposable fixtures.

Reviewed applicable AGENTS.md/installed Next.js security guidance, README, chat/messaging/realtime guides, original chat and TS-RT-014 handovers, current schema/domain/tests/benchmarks, canonical block/unblock operations, identity/session/eligibility locking and migration infrastructure. TS-RT-014 remains historical capacity-limit evidence, not a successful production target for this correction.

## 3. Original review findings

| Priority | Finding | Correction |
| --- | --- | --- |
| P1 | Owner block edges against retained members disabled unrelated room participants | Individual owner/member gate plus bilateral author filtering |
| P1 | Lower moderators could restore administrator restrictions | Durable independent authority layers and current authority floors |
| P1 | Generic moderation could assign another member LEFT | Dedicated voluntary leave; generic LEFT rejected |
| P2 | Ownerless draft exception evaluated to SQL NULL | Explicit non-null owner and `IS NOT TRUE` rejection |
| Engineering | SQL/policy discovery drift | Actual PostgreSQL parity in both directions and later pages |
| Engineering | Compressed sensitive control flow | Focused readable control flow with semantic proof |
| Engineering | Independent cursor writes serialized on room UPDATE | Comparable bounded contention investigation and narrow safe correction |

Later review also identified incomplete moderator role audit, duplicate voluntary audit and blocked-member CAS metadata recovery. These are covered by additional corrections and regression tests below; none grants body access or lower-authority mutation rights.

## 4. Defects independently reproduced

`tests/integration/chat-corrections.test.ts` contains four tests asserting correct behaviour. Against real PostgreSQL and unmodified baseline production source, `baseline-red-v1` produced **0 passed/4 failed**, exit 1, no cancelled/skipped/TODO tests, native 2,579.3745 ms / command 2,684.9968 ms.

| Reproduction | Observed baseline result | Corrected evidence |
| --- | --- | --- |
| Former student leaves/blocks owner; unrelated read/send/discovery and owner update checked independently | Unrelated read/send/discovery false; owner configuration update already remained available | All four checks passed in corrective PG and later full rounds |
| Administrator bans student; moderator requests ACTIVE with current CAS | Missing expected rejection: restoration accepted | Rejected; stored ban/generation/version retained |
| Moderator assigns another member LEFT | Missing expected rejection: forced voluntary departure accepted | Rejected; target active state/CAS retained |
| Direct SQL inserts ordinary active membership into platform draft | Missing expected rejection: INSERT accepted | Rejected with actual SQLSTATE 23514 and rolled back |

Before those reproductions, the reviewed baseline separately passed **99 chat unit and 59 PostgreSQL tests**. Existing passing tests did not prove these defects absent. Original red and subsequent green/failed intermediate logs remain under ignored `dist/ts-chat-001a/`.

## 5. Root cause of each defect

The original loader combined caller and owner block edges against all retained room memberships into one participation denial, giving an unrelated former member room-wide denial power through the owner. Individual participation and historical author visibility needed separate policies.

Membership status lacked durable historical restriction authority; current moderator authority could restore a state without knowing that a platform administrator imposed it. Generic status mutation also treated LEFT as an imposed management transition rather than voluntary departure.

The SQL draft exception negated an expression containing `identityId = NULL` for platform rooms. `IF NULL` skips the exception branch. Requiring a non-null owner and rejecting when the exception `IS NOT TRUE` closes that structural bypass.

## 6. Corrected blocking policy

A bilateral tutor-owner/member block restricts only that member's ordinary discovery/admission/read/send access. Unrelated eligible participants and legitimate owner management remain available, including when the blocking account is a former member. Current owner verification/account eligibility loss and platform suspension retain room-wide effect.

Ordinary blocked peers may otherwise participate. SQL excludes the reader's blocked authors in both directions, including retained authors after departure, before LIMIT and within the current history boundary. Forward/backward numeric keysets preserve stored sequence values and visible-message cursors. Consecutive hidden messages do not consume the visible page limit; messages are not deleted or renumbered. Ordinary member projections likewise hide blocked peers.

Hidden read targets fail INVALID_INPUT even behind the cursor; later visible targets may advance across gaps. Blocking does not rewind a monotone cursor or change a membership boundary. Unblocking restores only currently permitted access, never stale generations or an independently restricted membership. Own-message idempotent replay rechecks current participation first. TS-CHAT-012 must count visible eligible messages rather than subtract sequence numbers; future transport/previews/search must apply the same author policy before content return.

An explicit `getMembershipForManagement` projection addresses the later blocked-member CAS recovery gap. A current authorised room moderator/owner or platform administrator can select one known target by `roomId` and exactly one of `userId`/protected `identityId`, including a detached account. It returns exactly roomId, identityId, membershipRole, membershipStatus, membershipGeneration and version. It reveals no body, personal profile, join/leave/history boundary or private read cursor. Ordinary filtered projections stay filtered; metadata access does not grant mutation, escalation, lower-floor restoration or body access. Seven new tests cover this exception and current-state revalidation.

The distinct `getMembershipForDeparture(actor, {roomId})` operation returns the same six fields only for the caller's own currently active nonowner membership, using `canLeaveRoom`. It allows a fresh session to refresh the voluntary-leave fence after owner blocking, expiry or other ordinary body-access loss. No peer selector, body/read metadata, compulsory-owner departure or restriction-to-LEFT conversion is permitted. The actual departure rechecks current state and CAS. Its focused 11-record file and all three final 164-record chat PostgreSQL rounds passed, including unchanged content denial, stale tokens and one truthful departure audit.

## 7. Corrected moderation hierarchy

The canonical hierarchy is `platform_admin` > `room_owner` > `room_moderator` > `room_member`. Current authority comes from server-controlled state. A persisted historical restriction keeps its authority when the imposing account is demoted/deleted; no caller authority field or historic-audit parsing controls current permission.

`chat_room_restriction` retains one row per room/member/authority with status, protected imposing identity, database timestamp/source, active/cleared state, protected clearing identity and optimistic version. Authority keys are immutable. Clearing retains the row; a later imposition advances its version. Canonical provenance requires a protected actor. Sources are canonical, legacy_unknown and draft_integrity.

Independent layers coexist. Effective status is strongest severity (`banned` > `restricted` > `removed`), while the highest active authority governs management. An administrator removal does not erase an independent moderator ban. Explicit clear names exactly one layer and checks its version plus membership generation/version; other layers survive. Generic ACTIVE clears only one active layer when authorised; multiple layers require explicit selection. Reducing an existing layer's severity requires a deliberate clear then separately authorised imposition. Last-layer restoration checks current target/owner/audience/block eligibility, lifecycle and capacity, without an administrator body/eligibility bypass.

## 8. Corrected membership transitions

| Transition | Rule |
| --- | --- |
| Self ACTIVE → LEFT | Dedicated leaveRoom with current authentication/generation/version; ordinary member or moderator |
| Compulsory owner → LEFT | Denied |
| Generic LEFT, including self | Rejected by strong type, validator and policy |
| LEFT → ACTIVE | Eligible public self-rejoin with expected generation, or authorised admission |
| Restricted status imposed/strengthened | Durable authority layer respecting current highest floor |
| Restricted status/role replaced by lower actor | Denied; cannot bypass through intermediate states or promotion |
| Explicit clear | One layer; others remain effective |
| Last clear/restoration | Current eligibility/lifecycle/capacity, fresh ordinary-member generation/history boundary |
| Existing member through addMember | Conflict; no duplicate/restoration bypass |

Every layer change advances database-managed restrictionRevision and membership generation/version even when effective status stays unchanged. Rejoining cannot silently restore moderator privileges or pre-boundary content. Mixed restriction/role mutation is rejected. Dedicated leave emits one truthful voluntary_departure, not a duplicate status event misrepresenting an imposed action.

## 9. Corrected database trigger

Draft insertion is admitted only for the non-null tutor owner's initial compulsory membership in an unexpired draft. `(exception) IS NOT TRUE` rejects SQL NULL. Ordinary/moderator platform draft admission, unrelated tutor draft members and invalid lifecycle/expiry admission fail 23514.

Membership status must match active restriction layers. Restriction triggers protect keys/provenance, retain cleared rows, synchronise effective status/revision and preserve compulsory owner integrity. Exact cursor-only updates use room SHARE only when all non-cursor membership fields match OLD; no caller flag/GUC selects this class. Structural/restriction mutations retain room UPDATE. A canonical cursor transaction locks room SHARE then its own member FOR UPDATE before observing the cursor. Original message, capacity, sequence, ownership and append-only audit guarantees remain.

## 10. Database migration details

New additive migration: `db/migrations/018_chat_room_permission_corrections.sql`. Migration 017 and earlier files remain unchanged. It adds restriction table/index and member revision, replaces membership/audit validators, adds two invoker trigger helpers and expands minimal audit enums. Helpers retain `pg_catalog` search paths/trusted schema qualification and no PUBLIC/worker grants.

Existing removed/restricted/banned memberships receive conservative platform_admin/legacy_unknown layers without invented actors. Their old status, read/history boundary, generation and version are preserved. Existing active platform-draft memberships receive platform_admin/draft_integrity restrictions; original messages/ownership/boundaries/cursors/old audits remain, stale-authority fences advance and a truthful machine audit has null actor. No history/account is deleted and no access silently granted.

This is a conservative current-state quarantine, not an exact detector of NULL-bug insertions. A legal migration-017 active → suspended → draft lifecycle can also leave active platform-draft memberships, as exercised by the populated migration fixture. All such memberships are quarantined under the corrected invariant. After room reactivation, explicit administrator restoration still requires current eligibility and normal admission checks; the migration invents no human provenance or automatic restoration.

Apply through 018 with the current migration principal before corrected chat code. Review writer restriction SELECT/INSERT/specific UPDATE and invoker EXECUTE grants separately. No reset/down migration is required; retain additive restriction data on rollback and do not assume pre-correction moderation binaries compatible. Use a reviewed compatible forward fix.

## 11. Files created

| Area | Files |
| --- | --- |
| Migration | db/migrations/018_chat_room_permission_corrections.sql |
| Authority units | tests/chat-authority.test.ts |
| Original four reproductions | tests/integration/chat-corrections.test.ts |
| Migration/integrity | tests/integration/chat-corrections-migration.test.ts |
| Fourteen-case SQL admission grid | tests/integration/chat-admission-integrity.test.ts |
| Blocking/history/concurrency | tests/integration/chat-blocking.test.ts |
| Authority/restoration/audit | tests/integration/chat-authority.test.ts |
| SQL/policy parity | tests/integration/chat-parity.test.ts |
| Narrow cursor races | tests/integration/chat-read-cursor-concurrency.test.ts |
| Privileged management and self-only departure metadata | tests/integration/chat-management.test.ts |
| Controlled contention | benchmarks/chat-room-contention.ts |
| Corrective handover | docs/ts-chat-001a-handover.md |

Ignored execution wrappers/logs, preserved baseline source, diagnostics/reports and private fixture credentials remain under dist and are not files to commit. The final audit records these 12 new files and the 17 modified paths below.

## 12. Files modified

The final change contains 17 modified files and the 12 new files in section11.

| Modified path | Purpose |
| --- | --- |
| `README.md` | Current correction and migration references |
| `docs/chat-rooms.md` | Current hierarchy, blocking, metadata projections, migration and locking contract |
| `docs/ts-chat-001-handover.md` | Two-line corrective reference; historical content preserved |
| `package.json` | Bounded contention command |
| `tsconfig.chat.json` | Strict coverage of new chat tests |
| `src/lib/chat-rooms/types.ts` | Durable restriction and transition types |
| `src/lib/chat-rooms/permissions.ts` | Canonical authority, eligibility and voluntary-leave policy |
| `src/lib/chat-rooms/validation.ts` | Strict membership/layer/CAS inputs |
| `src/lib/chat-rooms/transactions.ts` | Actor/owner block isolation, narrow cursor locks and readable control flow |
| `src/lib/chat-rooms/repository.ts` | Layer mutations/audits, filtered histories, six-field management/departure projections |
| `tests/chat-permissions.test.ts` | Corrected canonical policy expectations |
| `tests/chat-validation.test.ts` | Strong transitions and invalid/forged request coverage |
| `tests/integration/chat-concurrency.test.ts` | Relevant owner blocks and canonical held-client restrictions |
| `tests/integration/chat-foundations.test.ts` | Corrected owner/member block expectation |
| `tests/integration/chat-migration.test.ts` | Additive018 structures, grants and populated upgrade |
| `tests/browser/messaging-receipts-browser.test.ts` | CaseK causal reconciliation prerequisite only |
| `tests/browser/messaging-email-browser.test.ts` | Case6 signed-out readiness prerequisite only |

All original browser outcome assertions remain. Private messaging/auth/realtime production code is unchanged for the two harness fixes. No public app route/UI/navigation, provider, normal environment or Railway configuration changes are included. Execution wrappers/logs and fictional credentials remain ignored under dist.

## 13. Security implications

Individual blocks no longer grant unrelated-room denial. Bilateral author filtering and current eligibility precede content return. Opaque actors, authoritative PostgreSQL state, protected identity/session locks, exact fields/parameterised values and generation/version checks remain. Private/missing/unauthorised targets are concealed before CAS checks.

Historical authority/source are server-controlled. Unknown restrictions keep the highest floor. Lower actors cannot relabel, weaken, clear, promote or recreate a way around a higher restriction. The explicit six-field management read exposes only necessary CAS/role/status metadata after current moderation authorization; all mutation checks remain separate. Audit/member/restriction changes are atomic. Restricted writer tests positively impose/clear layers while denying account secrets/private bodies and history deletion. No per-user RLS or superuser constraint is claimed.

## 14. Safeguarding implications

Under-18, unknown age, missing/ineligible profiles and reserved supervised groups remain denied. Guardian links confer no automatic membership or private information. Owner eligibility loss and platform suspension retain room-wide effect. Administrator management grants no ordinary body inspection. Group membership grants no new private initiation permission. Child supervision, safeguarding inspection and future delivery remain their own reviewed work.

## 15. SQL and TypeScript authorisation parity

The real discovery query is compared in both directions with independently evaluated canDiscoverRoom policy over current account/room/member/block state. Only row mapping is shared, not SQL WHERE predicates. A bounded 2×5×3 ownership/audience/visibility matrix is extended by lifecycle/expiry, membership states, deleted/revoked owners and relevant/unrelated block edges.

Eleven actor classes cover admin, owner, verified/unverified tutor, adult student/guardian, under-18, unknown age, missing profile, restricted messaging and account ban. Later pages, visible-only cursors, progress/duplicates and private detail concealment are checked. Current account ban rejects NOT_AUTHORIZED before metadata rather than pretending to be an empty successful listing. Parity passes in all three final 164-record PostgreSQL rounds after both metadata projections.

## 16. Transaction and concurrency guarantees

Sorted current account/profile/identity locks precede session, room and mutation rows. Actor/owner/target rows use SHARE; canonical block/unblock uses UPDATE on the affected two protected identities. Already authorised activity retains locks through commit/rollback; a block first is observed by later waiting activity. No global room lock is added to private blocking. Raw privileged maintenance must follow canonical protocols or quiesce activity.

Read/list operations retain room SHARE; cursor advancement uses room SHARE then own member UPDATE before loading its cursor. Structural writes, restrictions, capacity and atomic sequence allocation retain room UPDATE. Session expiry is rechecked before commit with existing timeout/retry bounds. No transaction calls an external provider.

Independent PostgreSQL tests cover both block/send orders, peer block/unblock with history/discovery/join and unrelated progress, simultaneous ban/restoration, different-member cursor progress, same-member monotonicity and suspension/member restriction/owner-verification ordering. Direct SQL verifies mixed structural/revision changes remain exclusive. Shared cursor readers can still delay writers; sustained contention remains a measured limitation.

## 17. Performance benchmark methodology

The final comparison uses the preserved reviewed baseline in `contention-before-v2.json` and the corrected implementation, including both narrow membership projections, in `contention-after-v4.json`. Both passed. The exact executed entry points were:

```sh
node --import tsx dist/ts-chat-001a/baseline-contention-v2.ts
node --import tsx dist/ts-chat-001a/corrected-contention-v4.ts
npm run chat:benchmark -- --output dist/ts-chat-001a/query-plans-v4.json
```

The ignored baseline wrapper loads the preserved `057c63ca91eee6093863373d4c87418a32428661` repository and opaque-actor resolver into an isolated nonce fixture migrated through 017. The corrected wrapper uses the final 018 implementation. The available `chat:benchmark:contention` alias is not substituted for this actual execution provenance. All eight baseline report source hashes still match their preserved files. The common workload SHA-256 is `8452b3628063651a148b4a4eb0d8c8df921055b248dce6f0cb0b24fe363d8a5d` in both reports. The independent final contention/query before-and-after source snapshots both report `verified: true`, with aggregate source SHA-256 `01512ec6d4e29d54e0ab97bf8a5007f005c5cc7f657ba3b631bcb6d75c14923e`.

The identical bounded workload has 10/50/100/250/500-member cohorts, 505 synthetic accounts and eight workers. The primary pool is capped at eight, monitor at one and fixture owner at one: at most ten owned PostgreSQL connections. Stored accounts/sessions do not reserve connections. Each cohort's members advance their cursors through sequences 5, 10 and 20 while thirty sends, thirty history reads, five join/leave cycles and five restriction/restoration cycles are interleaved. This is finite background work queued early, not a sustained arrival rate throughout the 500-member cohort. No other test/load controller overlapped the measured runs.

Reports include operation counts/rates and p50/p95/p99/max latency, pool acquisition and waiting counts, raw PostgreSQL errors/deadlocks/timeouts, requested 20 ms lock sampling with actual gaps, resources, final cursor/order checks, provenance, fixture isolation and cleanup. Outside throughput timing, recent-history requests fill ten visible rows behind a 55-row hidden-author tail. Forward requests verify ordered visible results and author exclusion on the same corpus; their initial cursor reaches visible rows before that tail. Separate integration tests exercise hidden-gap pagination in both directions. The baseline deliberately expects its known blocked-history denial in that phase; its defect is not disguised as passing corrected filtering.

These measurements compare the reviewed implementation with the complete correction, including the narrow cursor lock change; they are not a single-variable production experiment. Earlier failed `before-v1` remains preserved: its final zero-workspace-journal expectation was invalid because profile creation/canonical blocking legitimately writes workspace invalidations. That harness-only expectation was corrected without relaxing cursor/order/privacy checks. Intermediate `after-v1`/`after-v2`/`after-v3` and query reports remain historical snapshots; only the final v4 results below represent the final projection source.

## 18. Before-and-after benchmark results

The final reports are PASS with identical workload hashes and verified source provenance. Each run completed 3,130 successful operations, including 2,730 cursor advances across 910 cohort memberships. Every operation succeeded; raw PostgreSQL error maps, deadlocks, statement cancellations/timeouts and lock timeouts were all zero. All 910 final cursors reached 20; every cohort retained fifty distinct, ordered messages at sequences 1–50, an active moderation target and a voluntarily departed join/leave target.

All latency values below are milliseconds. Each cell gives reviewed baseline → final v4:

| Members | Operations/s | Cursor p50 | Cursor p95 | Cursor p99 | Cursor max | Samples with lock waits / total |
| --- | --- | --- | --- | --- | --- | --- |
| 10 | 141.297 → 183.644 | 66.101 → 31.034 | 79.251 → 54.677 | 80.985 → 63.027 | 80.985 → 63.027 | 36/36 → 26/28 |
| 50 | 135.514 → 250.328 | 60.315 → 19.006 | 77.351 → 50.442 | 83.443 → 60.597 | 84.136 → 60.614 | 78/79 → 37/43 |
| 100 | 134.574 → 329.158 | 59.761 → 16.949 | 71.255 → 42.500 | 78.655 → 57.694 | 84.292 → 64.802 | 130/131 → 33/54 |
| 250 | 132.283 → 357.940 | 59.661 → 16.709 | 72.114 → 26.384 | 86.485 → 49.187 | 91.201 → 61.394 | 289/290 → 98/107 |
| 500 | 129.507 → 364.868 | 60.263 → 18.646 | 74.585 → 30.705 | 84.199 → 43.507 | 94.655 → 58.008 | 566/567 → 58/197 |

Summed load time fell from 23,774.014 to 9,321.399 ms; whole report time was 39,708.593 → 24,735.567 ms (command time 40,197.1762 → 25,188.2545 ms). At 500 members, throughput was 2.817× baseline and cursor p95 fell 58.832%. Shared room readers can still delay exclusive structural work. Send latency worsened in several cohorts: at fifty members, p95 rose 73.802 → 101.591 ms; at 250, send p99/max rose 74.227 → 1,495.750 ms; at 500, send p95 rose 79.123 → 158.989 ms and max 80.786 → 544.259 ms. The improved cursor distribution therefore does not demonstrate universal latency improvement or starvation freedom under sustained readers.

Pool acquisition measurements were:

| Members | Acquisitions | Acquisition p50 ms | p95 ms | p99 ms | max ms |
| --- | --- | --- | --- | --- | --- |
| 10 | 110 | 0.017 → 0.017 | 0.465 → 0.448 | 0.873 → 0.880 | 1.173 → 1.218 |
| 50 | 230 | 0.018 → 0.018 | 0.037 → 0.038 | 0.235 → 0.239 | 0.311 → 0.324 |
| 100 | 380 | 0.016 → 0.017 | 0.028 → 0.027 | 0.181 → 0.176 | 0.266 → 0.250 |
| 250 | 830 | 0.014 → 0.017 | 0.028 → 0.026 | 0.063 → 0.064 | 0.249 → 0.257 |
| 500 | 1,580 | 0.014 → 0.016 | 0.022 → 0.026 | 0.035 → 0.057 | 0.249 → 0.287 |

Both runs reported zero queue-classified acquisition waits/failures, while transient `waitingCount` reached seven. Those are separate observations and do not mean an entirely empty pool queue. Primary connections peaked at eight; sampled total owned/active PostgreSQL backends peaked at nine, below the ten-connection bound. At most seven backends were waiting. Sampled wait events included transaction-ID and tuple locks. The requested 20 ms sampling interval had maximum actual gaps of 27.684 → 27.391 ms; counts are observations, not cumulative lock duration, and short waits can be missed. Waiting-backend observations per cohort were 205/462/772/1,760/3,437 → 137/157/136/205/174. No monitor query error was reported.

The environment was Node 24.10.0 on Windows x64 with twelve logical Xeon W-2135 CPUs; PostgreSQL 17.12 was limited to two CPU cores/512 MiB, with 64 MiB shared buffers, 2 MiB work memory and 100 configured maximum connections. Sampled controller peak RSS was 219.375 → 220.828 MiB; controller user/system CPU was 7.187/2.969 → 7.031/2.828 seconds. These are process observations at operation boundaries/requested monitor polls, not continuous PostgreSQL CPU/memory telemetry. Origin replication mode, triggers and validated constraints remained enabled.

All ten final corrected recent/forward requests returned ten visible ascending rows with zero hidden-author rows. The five recent requests crossed the 55-row hidden-author tail; the five forward requests returned earlier visible rows on that corpus. Forward hidden-gap traversal is covered separately by integration tests. The ten baseline requests retained their expected `UNAVAILABLE:BLOCK_CONFLICT` outcome outside the timed load. Final fixtures contained 505 accounts, five rooms and 375 messages, zero blocks, no private conversations/messages/participants and no push/email jobs. The 524 workspace invalidations were the legitimate 504 profile-seed plus twenty canonical block/unblock invalidations; group load/tail added none. Both reports confirm monitor closure and owned-fixture cleanup.

The finite eight-worker SQL workload does not establish an HTTP/realtime user target, production capacity, sustained write fairness or dense-history worst-case cost. It contains no transport/server/browser layer or external provider call. Future larger hidden gaps, deep audit retention and sustained hot-room workloads need separate evidence.

## 19. Query plan findings

Final `query-plans-v4.json` passed all 77 `EXPLAIN ANALYZE/BUFFERS` plans with 1,000 accounts, twenty rooms, 2,000 memberships and 5,000 messages actually present. Both independent source snapshots verified unchanged source during execution with the same aggregate hash recorded in section 17. Maximum isolated server execution was 0.453 ms. Whole run time was 13,966.9490 ms; command time was 14,557.2568 ms. The fixture seeded at most 1,000 rows per batch; triggers were enabled, constraints validated and replication role was origin.

History used the room/sequence unique index and bilateral block indexes; membership pages used membership/identity/block indexes. Discovery, owner lookup and idempotent replay used their relevant indexes. Seventy-seven plans cover the recorded discovery/details/own-state/member/history/audit/replay/count/owner query shapes; they are not 77 independent load or browser tests. Application timing summaries include supporting statements and network/driver time, which are distinct from isolated server execution values.

The planner selected a sequential scan for the shallow audit fixture (twenty stored audit rows, one matched; plan execution 0.064 ms), and active count over 2,000 memberships (999 matched; 0.403 ms). Those small-table choices do not justify forcing an index. Total relation storage was 3,612,672 bytes, including 1,449,984 index bytes. Sampled controller peak RSS was 91.000 MiB at bounded operation/batch boundaries, not continuous resource sampling. Private push/email job counts were zero; owned schema/pool cleanup was confirmed.

This plan fixture has empty block edges and shallow audits. The separate contention phase demonstrates filtering across 55 hidden rows; it does not prove 100,000-row blocked-history or deep-retention cost. The results support the present bounded SQL query shapes and correctness checks, with no HTTP, realtime or production-capacity claim.

## 20. Unit test results

Reviewed baseline chat units passed 99/99 (native 2266.6206 ms / command 2774.2331 ms). Final source results below are actual executed commands, not inferred from the earlier passes. Named aliases overlap the 1,348 unique npm-test records and are not added to that total. Passing summaries have zero failures, skips, cancellations and TODOs.

| Exact command | Result / tests | Native / command ms |
| --- | --- | --- |
| `npm test` | PASS, 1348 | 35407.9089 / 35774.1524 |
| `npm run chat:test` | PASS, 126 | 2327.2703 / 2716.1763 |
| `npm run messaging:test` | PASS, 542 | 20744.2013 / 21125.1161 |
| `npm run realtime:test` | PASS, 474 | 10008.334 / 10385.1998 |

The focused 104-case policy/validation/authority run is a subset, not additional unique coverage. Its actual command was `node --import tsx --test tests/chat-permissions.test.ts tests/chat-validation.test.ts tests/chat-authority.test.ts`. Final evidence uses final-*-v3 logs/metadata after both minimal metadata projections and the browser barriers were implemented.

## 21. PostgreSQL integration test results

Reviewed baseline existing chat PostgreSQL tests passed 59/59 (native 10943.3875 ms / command 11021.3486 ms). All four frozen correct-behaviour regressions then failed before production changes (0/4 passed). The same four runtime assertions passed after correction; a later type-only LEFT cast preserves its deliberately invalid runtime object. The first 7/8 focused attempt exposed a synchronous rejection before assert.rejects obtained a promise; changeMembership became consistently async, then the same four plus migration cases passed 8/8 (native 4846.7142 / command 4925.1042 ms).

| Scope | Expected distinct test records | Result | Native / command ms |
| --- | --- | --- | --- |
| Chat, each final round | 164 | PASS, 164 | 42217.8484 / 42597.4386 |
| Existing private messaging | 269 | PASS, 269 | 162358.8129 / 162434.3118 |
| Existing realtime | 67 | PASS, 67 | 29219.063 / 29583.3811 |

Final unique PostgreSQL coverage is 164 chat + 269 private messaging + 67 realtime = **500 records** when all listed gates pass; repeated chat rounds are not extra distinct tests. The new management/departure file passed 11/11 focused records (native 4473.1976 / command 4548.9183 ms); it covers both block directions, fresh CAS/capacity management, deleted authors, current authority/session, and voluntary leave after block/owner-verification loss/expiry/suspension without gaining body/member reads. Earlier authority+management 41/41 passed before the four departure records were added.

The full chat suite includes the fourteen-case direct-SQL admission grid, clean/populated migration, authority overlap/restoration/audit/rollback, bilateral historical filtering/keysets, SQL/policy parity, private ACL tests and five deterministic cursor races. Role-audit fixes first passed 34 focused records, then all repeated full rounds. Initial expanded failures and their causal harness corrections are retained; no failing assertion was disabled.

Exact commands include `npm run chat:test:db`, `node --import tsx --test --test-concurrency=1 tests/integration/chat-corrections.test.ts`, `node --import tsx --test --test-concurrency=1 tests/integration/chat-corrections.test.ts tests/integration/chat-corrections-migration.test.ts`, `node --import tsx --test --test-reporter=tap tests/integration/chat-management.test.ts` and the serialized private equivalents in section 23. All database URLs were explicitly injected from the task-private fixture; normal DATABASE_URL was deleted from child environments.

## 22. Three consecutive chat test runs

The final frozen functional source is tested by three consecutive unit → PostgreSQL rounds. Each passing round contains **126 unit and 164 PostgreSQL records**, with no failures/skips/cancellations/TODOs. Repeats verify consistency, not 378/492 unique cases.

| Round | Unit result; native / command ms | PostgreSQL result; native / command ms |
| --- | --- | --- |
| 1 | PASS, 126; 5361.1611 / 5763.4036 | PASS, 164; 82170.2714 / 83193.2243 |
| 2 | PASS, 126; 2289.0423 / 2659.8999 | PASS, 164; 46348.176 / 46726.9334 |
| 3 | PASS, 126; 2132.8578 / 2503.6305 | PASS, 164; 42217.8484 / 42597.4386 |

Exact aliases: `npm run chat:test`, then `npm run chat:test:db`, repeated three times by final-database-checks-v3.cjs. PostgreSQL uses guarded test mode and serialized files; ordinary unit authentication semantics are retained. Some functional rounds overlapped host static/global checks, so their wall times are not isolated performance samples. Earlier 126/153 and 126/160 rounds remain preserved as earlier source revisions, not the final count.

## 23. Existing messaging regression results

Existing private messaging 269/269 and realtime 67/67 PostgreSQL regressions passed with migration 018. Messaging native 162358.8129 ms / command 162434.3118 ms; realtime native 29219.0630 ms / command 29583.3811 ms. The existing messaging files were serialized to respect the known 512 MiB parallel-file OOM limit; assertions were unchanged. This is an equivalent complete suite, not a claim the original parallel alias ran:

`node --import tsx --test --test-concurrency=1 tests/integration/messaging-*.test.ts`

`npm run realtime:test:db`

Final source manifests prove every private production/runtime file and migration 018 remained byte-identical after those regressions. Final global units/types/builds were refreshed after the additive chat metadata methods. No private product code changed for browser fixes.

| Exact browser command | Selected result / records | Native / command ms | Evidence version |
| --- | --- | --- | --- |
| `npm run messaging:test:browser` | PASS, 20 | 80168.4026 / 80531.4189 | v2 |
| `npm run messaging:test:live` | PASS, 54 | 490067.0106 / 490412.0357 | v1 |
| `npm run messaging:test:recovery` | PASS, 24 | 517285.8152 / 517647.3091 | v1 |
| `npm run messaging:test:typing` | PASS, 19 | 467206.7293 / 467555.7439 | v1 |
| `npm run messaging:test:presence` | PASS, 19 | 516166.419 / 516532.5601 | v1 |
| `npm run messaging:test:receipts` | PASS, 16 | 439336.6761 / 439683.0616 | v2 |
| `npm run messaging:test:push` | PASS, 17 | 200100.1377 / 200465.4385 | v1 |
| `npm run messaging:test:email` | PASS, 7 | 67531.0474 / 67889.9504 | v2 |
| `npm run realtime:test:browser` | PASS, 17 | 49629.2475 / 49973.0713 | v2 |

The selected nine full aliases total **193 test records** when all rows pass. Five untouched suites use the first build 6ob2w1ONyrPVJuhmKUiHl; the four v2 aliases use the final build in section 24. Byte equality of their private runtime and unchanged harnesses supports the retained five results. Browser records, focused diagnostics and alias overlap are not added to the unique npm-test/PG totals.

The original first pass is retained: receipts 15/16 passed (native 433078.8620 / command 433460.7313 ms), email 6/7 passed (65721.1919 / 66088.9723 ms); other seven suites passed 170 records. This first pass failed two of 193 cases and is not relabelled all-pass.

Receipt K observed Read, then failed an immediate count while LISTEN-only recovery could invalidate its projection. LISTEN readiness occurs before awaited downstream reconciliation. An unchanged isolated original K passed 1/1, so the exact original disappearing DOM element remains unconfirmed. The narrow test barrier now passively awaits a new successful dispatcher reconciliation, queue quiescence and its causally new browser recovery application; every original status/socket/order/unread/duplicate assertion remains. Corrected isolated K passed 1/1 (native 29890.0060 / command 29967.8408 ms). No manual refresh, assertion retry, product timer or listener behavior was introduced.

Email case 6 reproduced the same net::ERR_ABORTED at its destination navigation in isolation (native 11589.5151 / command 11672.6770 ms). Signing out while already on /account allowed an existing URL prerequisite to finish before the handler's pending location.replace. The test now awaits its existing signed-out account readiness helper before the unchanged notification-link navigation; every preference/version/return-target/page-error assertion remains. Corrected isolated case passed 1/1 (13714.7272 / 13789.4324 ms). Both full aliases must pass independently of those focused diagnostics.

Browsers used owned loopback ports 3100/3101, isolated fake accounts and fresh fictional test-only VAPID keys. Push/email aliases used controlled fake providers. No real delivery or normal environment edit occurred.

## 24. Production build results

Final source uses the following actual checks after both metadata projections and the narrow browser test barriers. Final web BUILD_ID: **`_urMOFEnhxo2QlXkIZNsH`**. No new public chat route appears in the build. Exact arrays/logs are retained in final-*-v3.command.json/.log; source/build timestamps are audited by the final evidence checker.

| Exact command | Result | Command ms |
| --- | --- | --- |
| `npm run lint` | PASS | 19226.7405 |
| `node node_modules/typescript/lib/tsc.js --noEmit --incremental false` | PASS | 8977.2527 |
| `npm run chat:typecheck` | PASS | 4945.0861 |
| `npm run messaging:typecheck` | PASS | 9827.9710 |
| `npm run realtime:typecheck` | PASS | 7159.6766 |
| `npm run realtime:client:typecheck` | PASS | 7018.0386 |
| `npm run perf:typecheck` | PASS | 5389.9026 |
| `npm run build` | PASS | 11712.2105 |
| `npm run realtime:build` | PASS | 2779.0584 |

Unit aliases and repeat rounds are reported separately above. The build controller uses an unused loopback database placeholder, test-only auth secret/public VAPID fixture and disabled optional workers. It performs no migration and contacts no real provider. Production mode is set only for builds. All normal environment files and service configuration remain unchanged.

## 25. Existing test expectations changed and justification

Two original canonical-block concurrency cases now block owner↔member instead of ordinary peer↔peer. The original foundations block case likewise uses owner→member instead of ordinary outsider→member. Their participation-denial/count/commit-order assertions remain unchanged. Under the corrected policy, peer blocks filter author content while otherwise eligible peers may participate; new blocking tests assert that policy directly.

The original LEFT reproduction has a **type-only cast** around its deliberately invalid runtime input because the stronger mutation type excludes LEFT. Its runtime object and rejection/retained-state assertions remain the same. The async API correction above handles promise rejection consistently; no expected outcome was changed to make a defect pass.

New parity harness handling recognises current account-ban rejection before listing. Pure old generic-LEFT expectations move to the dedicated leave policy. Clean-schema tests now include the fifth table/ninth chat helper and populated016 upgrade applies both additive migrations; existing account/private-data/function fingerprints and sensitive-read/history-write denials remain. These cases pass in the final suite; no valid security assertion was weakened.

Two old lock-race setups formerly updated `membershipStatus` directly to `removed`. They now insert a canonical `room_owner`/`removed` layer using the actual owner's protected identity through the same held clients/transactions, exercising the real restriction guard/synchronization. The simultaneous moderation harness follows direct and transitive `pg_blocking_pids` edges before releasing its gate; PostgreSQL may queue the second waiter behind the first. Neither change relaxes a final outcome or ordering assertion.

The readability-only pass used an in-memory TypeScript AST transform to compare normalized pre/post trees, permitting only added control-flow braces and split variable declarations. It preserved 199 literal-payload nodes/eight captured comments in `repository.ts` and ninety literal-payload nodes/three comments in `transactions.ts` (289 payload nodes/eleven comments total). Template head/middle/tail fragments are included; these are not 289 distinct SQL queries. A subsequent formatting/safe-guard pass rechecked literal payload equality. The proof is retained in this task's tool output, not a standalone report. This does **not** assert that the final implementation AST equals the original: explicit required-identity/fail guards, permission/audit corrections and cursor-lock optimisation are separate deliberate changes.

After all functional validation/measurements, `git diff --check` identified only an extra terminal blank line in each of `permissions.ts` and `validation.ts`. Exactly one newline byte was removed from each. Tested-before copies, before/after SHA-256 values and identical TypeScript printed-AST proof are retained in `dist/ts-chat-001a/final-eof-normalization-v1.json`. No expression, literal, comment or functional change occurred; the later final full tests/builds and v4 measurements include those normalized bytes. Final manifests match the current raw source exactly; no byte exception is required.

## 26. Remaining limitations

This is internal persistence/authorization work. No management UI, public route, discovery page, navigation, group transport/typing/presence/notifications, file/video, payment or new infrastructure is added. Supervised groups remain denied. Administrator content inspection and ownership recovery require their explicit future policies.

Trusted application/maintenance principals are not per-user RLS; raw maintenance must preserve canonical locking/provenance or quiesce activity. Migration 018 conservatively quarantines all current platform-draft active memberships, including legitimate earlier lifecycle rows; it cannot identify each row’s historical insertion origin. Restoration is explicit after activation/current eligibility. Finite SQL measurements do not certify sustained hot-room, deep audit/dense-block or HTTP/realtime production capacity. Existing private behavior is supported by recorded regression suites, not a claim to exhaust every possible schedule.

## 27. Outstanding technical debt

No unresolved scoped P0/P1/P2 was found after the final independent review and affected reruns. Resolved P2 findings include ambiguous mixed role/restriction requests, duplicate departure audit, missing initial/implicit moderator role audits, unavailable blocked-member management CAS and unavailable self-departure CAS after access loss. Regression coverage verifies hierarchy/rollback, exact metadata projections, fresh/stale tokens, retained authorship, capacity and one truthful voluntary event. Draft-quarantine provenance ambiguity is disclosed as a deliberate conservative policy, not an exact defect-origin detector.

Future work retains sustained contention, response projection, blocked-author visibility in delivery/search/previews, gap-aware unread accounting, ownership recovery, supervised safeguarding, retention and production load/resilience. These are explicit boundaries rather than shipped features.

Final cleanup passed: the exact owned PostGIS task container and its anonymous volume were removed automatically, test ports and workers are clear, OOM kills were zero, all five original container states/resources and the cached image were preserved. All audit pools closed before stop; database operations after stop: zero. No real account/database/provider, environment, Git history, remote or Railway deployment was changed. The accidental handover updater deletion was restored and the final audit verifies all 30 numbered sections and 45 distinct criteria.

## 28. Manual verification instructions

Apply additive migration 018 to the intended local database using `npm run db:migrate`, preserving existing data and earlier migrations. Use a separately supplied approved disposable loopback chat URL for test commands; never fall back to a normal application URL or run `db:reset` to install this correction. See [local fixture safeguards](chat-rooms.md#local-fixtures-and-verification).

Run `chat:typecheck`, `chat:test` and serialized `chat:test:db`; repeat the two chat test aliases three times, then the mandatory existing aliases/builds. Execute the bounded query/contention harnesses only against owned fixtures and retain reports/cleanup. No chat UI exists: inspect via the internal authenticated service or tests, never fabricate an actor/role/authority. Verify former/active owner blocks, peer history gaps, higher-authority restoration denial, explicit one-layer clear, dedicated voluntary departure and direct SQL draft rejection. Keep provider workers/credentials absent; send no real notifications.

## 29. Acceptance criteria evidence matrix

`PASS` below means the stated current evidence was executed or the bounded source-surface check was completed. `PENDING` means a required final execution/review is still missing; source implementation alone is not counted as a test pass.

| Criterion | Status | Evidence / remaining gate |
| --- | --- | --- |
| AC-001 Former member cannot disable unrelated room access | PASS | Original block regression red on baseline, green in current focused PG |
| AC-002 Active member block does not disable unrelated members | PASS | Both owner-block directions, unrelated read/send/discovery/admission |
| AC-003 Tutor block does not disable unrelated members | PASS | Active/former owner-block vectors in all three final PG rounds |
| AC-004 Affected participants remain protected | PASS | Participation, history, idempotent replay and hidden read-target checks |
| AC-005 Blocked historical content excluded | PASS | Bilateral author filters, retained former authors and unchanged stored bodies |
| AC-006 Forward/backward hidden-gap pagination | PASS | Visible keyset pages across twelve hidden messages; benchmark crosses fifty-five |
| AC-007 Unrelated eligible discovery preserved | PASS | Original former-member reproduction now returns the room |
| AC-008 Legitimate owner management retained | PASS | Original red/green plus both blocked-member directions, six-field fresh management CAS, deleted author/capacity and stale-token denial |
| AC-009 Owner verification loss remains room-wide | PASS | Existing/new revocation cases plus narrowed-cursor revocation race |
| AC-010 Platform suspension remains room-wide | PASS | Existing/new suspension cases plus narrowed-cursor suspension race |
| AC-011 Moderator cannot reverse administrator restriction | PASS | Original real-PG ban restoration regression red→green |
| AC-012 Owner cannot reverse administrator restriction | PASS | Lower-actor ACTIVE/status/role/explicit-clear authority matrix |
| AC-013 Moderator cannot reverse owner restriction | PASS | Owner/moderator authority and weakened-status rejection cases |
| AC-014 Higher authorised actor restores eligible member | PASS | Single-layer/explicit-clear positives; ineligible/capacity restoration denied |
| AC-015 Authority survives imposing account role changes | PASS | Canonical administrator demotion and conservative SQL provenance |
| AC-016 Authority survives imposing account deletion | PASS | Canonical administrator deletion and retained protected imposing identity |
| AC-017 Intermediate statuses cannot bypass authority | PASS | ACTIVE/REMOVED/RESTRICTED/LEFT replacement attempts and raw SQL fences |
| AC-018 Role changes cannot bypass authority | PASS | Higher-floor role denial, mixed-request rejection and truthful actual role audits |
| AC-019 Duplicate membership cannot bypass restrictions | PASS | Existing/new admission, self-rejoin and duplicate-row assertions |
| AC-020 Concurrent moderation preserves hierarchy | PASS | Independent-session ban/restoration with real transitive PostgreSQL wait proof |
| AC-021 Only affected member voluntarily leaves | PASS | Dedicated self-only leave plus fresh departure CAS after access loss; owners/restricted/nonmembers/forged selectors/session revocation denied |
| AC-022 Moderator cannot force LEFT | PASS | Original same runtime regression red→green |
| AC-023 Owner cannot force LEFT | PASS | All-actor generic LEFT rejection matrix |
| AC-024 Administrator action not misrepresented as departure | PASS | Generic LEFT rejection; dedicated leave emits exactly one truthful event |
| AC-025 Compulsory owner cannot leave | PASS | Existing/new owner leave denial and deferred compulsory-membership checks |
| AC-026 Draft platform ordinary SQL membership rejected | PASS | Original raw INSERT red→green, SQLSTATE 23514 |
| AC-027 Valid draft tutor-owner membership retained | PASS | Direct-SQL committed draft owner positive and parity fixture creation |
| AC-028 Unrelated draft tutor memberships rejected | PASS | Complete fourteen-case direct-SQL grid with explicit 23514 negatives |
| AC-029 Historical messages unchanged | PASS | Populated017 migration table fingerprints and retained draft-repair messages |
| AC-030 Existing ownership unchanged | PASS | Populated017 untouched-room fingerprints and immutable ownership guards |
| AC-031 Direct/supervised messaging unchanged | PASS | 269 private +67 realtime PG, refreshed units/types/builds and all nine full browser aliases pass |
| AC-032 Audits accurately represent authority/changes | PASS | Authority/clear/voluntary and moderator assignment/reset/rollback cases, all final rounds |
| AC-033 SQL/TypeScript discovery parity | PASS | Eleven actor classes, independent policy, bounded room matrix and later pages |
| AC-034 Readable permission-sensitive code | PASS | Focused control-flow review, semantic checks and passing global/type/lint/test gates |
| AC-035 Locking measured/documented | PASS | Actual reviewed-baseline/final five-cohort workloads, lock table and sampled wait limits |
| AC-036 Any optimisation preserves correctness | PASS | Narrow pure-cursor lock change plus five concurrency races and direct-SQL lock proof |
| AC-037 Clean/populated additive migration works | PASS | Clean install, populated017 upgrade, conservative repair, SQL integrity and rollback |
| AC-038 Original failures and corrected outcomes demonstrated | PASS | Baseline 0/4 PASS, current same four plus migration cases 8/8 PASS |
| AC-039 Existing applicable chat tests pass | PASS | Final 126 chat units/164 PostgreSQL records, zero failures/skips/cancellations/TODOs |
| AC-040 Three consecutive chat unit/PG runs | PASS | Three final consecutive alias pairs, each 126 unit/164 PG, recorded native and command durations |
| AC-041 Existing applicable messaging regressions | PASS | 1348 unique units including private/realtime aliases;269+67 PG;9 browser aliases/193 records pass |
| AC-042 Types and production builds | PASS | Global/scoped types, lint,1,348 units and both production builds; BUILD_ID recorded |
| AC-043 No new public endpoints/UI | PASS | Current changed-file/source surface review; internal domain/test/docs only |
| AC-044 Complete current documentation/handover | PASS | All30sections/45criteria,exactinventory/commands/migration/limits,cleanup and final file/link/source audits |
| AC-045 No outstanding scoped P0/P1 | PASS | Independent final review and affected reruns;no scoped P0/P1/P2 open;all completion gates pass |

## 30. Recommendation on readiness for TS-CHAT-002

**Ready for TS-CHAT-002 to build on this internal foundation, subject to independent senior review.** All 45 criteria pass with executed red/green, parity/concurrency, repeated chat, private/browser, build, bounded performance and cleanup evidence. No scoped P0/P1/P2 remains open. This recommendation neither implements the next ticket nor certifies production transport capacity. Future management surfaces must preserve explicit projection, authority floors, audit, safeguarding and private content concealment; administrator metadata authority still grants no automatic body access.

