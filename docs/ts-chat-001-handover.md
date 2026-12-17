# TS-CHAT-001 — Chat Room Database Foundation, Ownership and Permissions

> Historical handover: TS-CHAT-001A subsequently reproduced and corrects individual-block room denial, moderation authority, forced voluntary departures and draft membership integrity. See the [corrective handover](ts-chat-001a-handover.md) and [current architecture guide](chat-rooms.md); the original text and results below remain historical evidence.

This handover records the completed 17 December 2026 local engineering exercise. All 45 foundation acceptance criteria pass, with the executed scope and limits recorded below. No chat UI, HTTP endpoint, live room transport or production deployment is part of this ticket.

## 1. Executive summary

Four new tables and a dedicated server domain establish platform/tutor room ownership, visibility/audiences, membership lifecycle/capacity, immutable ordered messages, private membership read state and append-only administrative audit. Existing Better Auth, protected identities, PostgreSQL pools and private-message eligibility are reused without converting direct/supervised conversations into rooms. The domain denies unsupported supervised groups and separates administrator metadata authority from body access.

## 2. Starting repository state

Starting commit: `375953a974c3476fa5ce756e55853ed6e7dd0c48` (`feat(web): performance, load testing and production readiness`). Starting branch: `main`; working tree clean. The suggested feature branch was not automatically created, and no commit/push is performed by this work. Latest starting migration was `016_unread_message_email_notifications.sql`; `017` was free. Existing local parent/tutor account configuration is separate from this ticket and is not adopted or changed by its fixtures.

## 3. Repository review findings

Reviewed AGENTS.md, installed Next.js server/client-boundary guidance, README, messaging/realtime/push/email operational guides and TS-RT-007 through 014 handovers. The requested `docs/email-notifications.md` does not exist; `docs/message-email-notifications.md` is the current guide. Historical handovers describe their own ticket scope and are not current feature/capacity certification. TS-RT-014 is the current performance source: AMBER, target load unmet and measured hot-recipient contention. Existing migration fixtures load every later migration automatically, so private-message regressions also exercise new migration 017.

## 4. Architecture decisions

Chat is a separate domain under `src/lib/chat-rooms/`. Ownership has one authoritative immutable room field; membership role never implies ownership. Read state is integrated into one durable membership row rather than per-message/per-recipient rows. Room-level serialization provides capacity and sequence safety while shared account/profile/identity locks permit concurrent current eligibility checks. SQL constraints protect structure; canonical server transactions evaluate dynamic authorization. Full details and diagrams are in [chat rooms](chat-rooms.md).

## 5. Reused infrastructure

Better Auth/server sessions and opaque `TrustedMessagingActor`; the existing singleton authentication pool; protected `messaging_identity`; current `user`, `messaging_profile`, `user_block`; existing meaningful text, UUID and decimal bigint validation; transaction timeout/retry conventions; additive migration loader; Node test runner/PostGIS fixtures; operational/performance query-plan utilities. Existing private initiation, guardianship, preferences, receipt, recovery and notification rules remain independent.

## 6. New infrastructure

Internal chat repository/service, typed policy/validation modules, transaction/context loading, four chat tables and seven invoker SQL helpers. Guarded local synthetic fixtures and an isolated schema/query benchmark extend existing conventions. No runtime dependency, authentication system, broker, managed service or additional production database is introduced.

## 7–8. Files created and modified

Created files:

| Area | Files |
| --- | --- |
| Database | `db/migrations/017_chat_room_foundations.sql` |
| Domain | `src/lib/chat-rooms/types.ts`, `validation.ts`, `permissions.ts`, `transactions.ts`, `repository.ts`, `service.ts` |
| Local fixtures | `scripts/seed-local-chat-rooms.ts`, `scripts/lib/local-chat-room-fixture.ts` |
| Query benchmark | `benchmarks/chat-rooms.ts` |
| Units/guards | `tests/chat-permissions.test.ts`, `chat-validation.test.ts`, `chat-seed.test.ts`, `chat-fixture.test.ts`, `chat-benchmark.test.ts` |
| PostgreSQL fixture/tests | `tests/chat-test-helpers.ts`, `tests/integration/chat-migration.test.ts`, `chat-foundations.test.ts`, `chat-concurrency.test.ts` |
| Types/documentation | `tsconfig.chat.json`, `docs/chat-rooms.md`, `docs/ts-chat-001-handover.md` |

Modified files: `package.json` adds five chat commands; `README.md` links this foundation and updates the current migration number; `benchmarks/performance/browser.ts` adds the explicit `BrowserContext` import/annotation for a pre-existing build inference failure. That helper change changes no runtime behaviour or assertion. Existing migrations, dependency/lock files, app routes/UI/navigation and realtime source are unchanged. Generated reports, local controller scripts and private fixture credentials remain under ignored `dist/`.

## 9. Migration details

`db/migrations/017_chat_room_foundations.sql` is additive. No previous migration changes. The production migration creates no platform rooms, verified users or local fixture manifests. Its four tables use protected UUID references and bounded text/enums, with stable ownership, membership/history, sequence, idempotency, audit and capacity guards. All new tables/functions revoke PUBLIC privileges; no realtime/push/email role receives a new grant.

## 10. Entity relationships

```mermaid
erDiagram
    messaging_identity ||--o{ chat_room : "owner or creator"
    chat_room ||--o{ chat_room_member : contains
    messaging_identity ||--o{ chat_room_member : joins
    chat_room_member ||--o{ chat_room_message : authors
    chat_room ||--o{ chat_room_audit_event : audits
    messaging_identity ||--o{ chat_room_audit_event : "actor or target"
```

Account deletion nulls the existing identity/user link and cascades its profile, while protected chat attribution remains. New chat foreign keys retain history and do not cascade delete rooms/messages/members/audits. Ordinary hard-delete/history rewrite operations are rejected; the restricted writer has no destructive history privileges.

## 11. Ownership model

Platform rooms have no tutor owner and survive the original administrator's deletion. Tutor rooms require one immutable protected owner and an active owner membership consuming one slot. Deferred room-creation integrity and membership guards prevent an orphan owner or leave/role promotion becoming a transfer. Transfer/closure/reassignment workflow is deferred to TS-CHAT-016; administrator metadata recovery does not transfer ownership.

## 12. Permission matrix

The [full matrix](chat-rooms.md#authority-and-permission-matrix) covers anonymous, missing/ineligible, adult student/guardian, under-18/unknown age, unverified/verified tutor, owner, moderator, active/former/restricted/banned member and administrator. Ordinary content requires current account/audience/owner/membership/generation/status/expiry/block authorization. Owners manage their eligible rooms; moderators cannot grant platform authority or manage owners/other moderators. Administrators manage metadata/suspension but do not automatically read or send bodies.

## 13. Safeguarding decisions

Under-18, unknown age and reserved supervised group participation fail closed. Guardian relationships confer neither room membership nor another student's information. Private rooms do not override safeguarding. An eligible tutor owner may participate in their own adult-student/guardian audience classroom; this exception never authorizes supervised participation. Room membership does not change private-message initiation policy. Future group block presentation, child supervision and content-inspection authority require later product/safeguarding review.

## 14. Membership lifecycle

One retained `(roomId,identityId)` row supports active/left/removed/restricted/banned states. Generation/version fences stale actions; self-rejoin is only from left with a current generation. It resets moderator role and history/read boundaries. Restricted/banned/removed restoration requires current management authority and target eligibility. Capacity counts active rows under the room lock, including the owner. Deleted ordinary accounts can be removed through protected-identity recovery with CAS, without erasing authored messages.

## 15. Account deletion and revocation

Eligibility is read under current transaction locks. Owner deletion, ban, verification loss, restricted messaging, role change or lost adult eligibility denies ordinary room access immediately rather than waiting for cleanup. A room's stored lifecycle remains distinct from effective availability. Administrators can recover configuration or archive/suspend an unavailable room; they cannot use that authority as an ordinary body-reading bypass. Historical attribution and room ownership are retained, not silently reassigned.

## 16. Database integrity

Composite membership/message foreign keys, unique current membership, room/sequence uniqueness, sender/client idempotency, trimmed Unicode bounds, enum/ownership/capacity/expiry checks, immutable originals and append-only audit. Read cursors require an existing permitted message and cannot regress or exceed the room allocator. The owner creation constraint is deferred only until its transaction commits. No unsafe cross-table CHECK or SECURITY DEFINER function is introduced.

## 17. Concurrency guarantees

Sorted account/profile/identity/session locks precede room/member locks. Real independent PostgreSQL sessions test last-slot joins, duplicate membership, room status and removal during send, owner/profile/ban changes, numeric sequence allocation, duplicate client keys, monotone reads and canonical block ordering. Authorize first, then compare another member's expected version, preserving private-room concealment. Membership generations/history prevent stale post-removal or rejoin access. No transaction includes an external provider call.

## 18. Database permissions

New tables/functions revoke PUBLIC and grant nothing to realtime/notification roles. Invoker functions qualify the trusted table schema and use `pg_catalog` search paths. A positive restricted-writer integration case verifies canonical creation/persistence/read with narrow existing metadata grants; negative cases deny account email, session tokens, passwords, private bodies and chat history/audit rewrites. `FOR SHARE` also requires column UPDATE privilege; do not document a SELECT-only role as sufficient. Exact tested grant SQL is retained in the migration integration test.

## 19. Query plans and performance

The actual guarded benchmark passed with **100,000 accounts, 1,000 rooms, 100,000 memberships and 100,000 messages**. Of these, 990 rooms are platform-owned and ten tutor-owned; 99,999 synthetic profiles are eligible. Active room sizes include 1,000, 500 and ten members, with the remainder distributed across the other rooms. The hot room contains 50,000 messages. All triggers/constraints remained enabled (`session_replication_role=origin`, zero disabled triggers or unvalidated constraints). SQL batches contain at most 1,000 rows.

All **84 captured EXPLAIN ANALYZE/BUFFERS plans** passed across ten operation labels. The canonical discovery/details/own-read/member/history/audit/idempotency samples include current authorization and transaction SQL. Two separately labelled structural probes cover active membership count and owner lookup. Canonical SQL wall-time totals range from 11.511 to 20.644 ms per sampled operation; the count and owner probes took 0.882 and 0.687 ms. These are individual warm samples, not percentile measurements or HTTP latency. Deduplicated plan execution times do not reconstruct complete transaction latency.

The 84 label-specific plans cover 18 distinct SQL texts. Selected substantive data plans are below; timings are PostgreSQL plan execution/planning milliseconds, not the full operation totals above. Root buffers are inclusive; descendant buffers are not added again.

| Data operation | Execution / planning ms | Root shared hits / reads | Rows returned | Observed index |
| --- | --- | --- | --- | --- |
| Discovery | 0.531 / 1.326 | 53 / 0 | 31 | `chat_room_pkey` plus eligibility/membership joins |
| Room details | 0.089 / 0.075 | 27 / 0 | 1 | `chat_room_pkey` |
| Own read state | 0.078 / 0.064 | 4 / 0 | 1 | `chat_room_member_pkey` bitmap |
| Member pagination | 0.136 / 0.057 | 48 / 0 | 51 | `chat_room_member_pkey` |
| Recent history | 0.154 / 0.080 | 5 / 0 | 51 | `chat_room_message_roomId_messageSequence_key` |
| Older history keyset | 0.116 / 0.073 | 7 / 0 | 51 | `chat_room_message_roomId_messageSequence_key` |
| Idempotent replay | 0.030 / 0.056 | 4 / 0 | 1 | `chat_room_message_sender_client_idx` |
| Active member count | 0.195 / 0.055 | 18 / 0 | 1 aggregate over 1,000 | `chat_room_member_active_idx` |
| Tutor owner lookup | 0.023 / 0.059 | 3 / 0 | 10 | `chat_room_owner_idx` |
| Audit keyset | 0.054 / 0.056 | 4 / 0 | 1 | `chat_room_audit_history_idx` |

All captured root shared-read and temporary blocks were zero; no JIT was used. The only executed sequential scan was the empty `user_block` relation (zero rows, 31 loops in discovery). There was no populated-table sequential scan in this sample. Empty block data and shallow audits limit those specific performance conclusions; index presence alone does not certify worst-case distributions.

Chat tables occupy **83,075,072 bytes total**, including **42,950,656 index bytes** (a subset of that total). Seed duration was 1,364,715.1555 ms; benchmark duration 1,365,540.7364 ms, command 1,365,931.5081 ms. Existing profile guards dominate the fixture seeding time. Unit/type/build work overlapped early account seeding, and had completed before canonical sampling/plans. The maximum observed controller RSS was 111,259,648 bytes at bounded operation boundaries; this is not continuous PostgreSQL/container telemetry. No private push/email jobs were created. The nonce-owned schema and pool were cleaned successfully.

Evidence is retained in ignored `dist/chat-room-benchmark/large-v1.json` and `dist/ts-chat-001/chat-benchmark-large-v1.*`. The complete non-document source snapshot was unchanged before/after (SHA-256 `4c6de11f5f7f72b0f48610562786d0bca4be38a8948853d8ff7ba9683488b326`). Plans are schema/query evidence only, not realtime or 100,000-user production certification. Audit depth is one creation event per room, block rows are empty, and owner lookup samples ten owned rooms. Dense-block, deep-audit, concurrent hot-room and sustained capacity evidence belongs to TS-CHAT-018. Per-room sequence/capacity serialization remains an explicit trade-off.

## 20. Local development fixtures

The guarded command creates six fictional platform rooms and eight representative tutor/state/capacity rooms in `tutorseekers_chat_development`. Its five synthetic identities use official Better Auth credentials and a local-only nonce ownership manifest. Unknown existing accounts are not adopted, successful reruns do not reset credentials/history/revoked fixture state, and no real tutor is automatically verified. The ordinary application database, Peter and Dave are outside the seed target.

Actual live verification passed: all 17 migrations applied; first seed produced five accounts, fourteen rooms and fourteen initial messages. A second seed preserved full owned-row and credential fingerprints. A foreign case-insensitive reserved-email collision was refused without modifying unowned rows; only the exact owned collision control was removed. Wrong-password rerun was refused without changes. Auth sessions, private conversations/messages and notification jobs remained zero. Total verification command duration was 15,562.5376 ms; evidence is `dist/ts-chat-001/schema-seed-live-v1.result.json`. This synthetic development database was later removed with the isolated task container during final cleanup; no fixture was left in a normal database.

## 21. Unit tests

The complete current suite passed **1,321 tests**, zero failures/cancellations/skips/TODOs: native 34,215.6916 ms, command 34,637.7373 ms. Named suites also passed: `chat:test` 99, `messaging:test` 542 and `realtime:test` 474. These overlap the full suite and are not added to 1,321. New chat units cover 77 policy/validation cases, 13 guarded seed cases, three fixture guards and six benchmark guards. Ordinary `NODE_ENV` was retained for these tests; Better Auth's explicit test mode disables origin checks and is not an interchangeable environment for the authentication assertions.

## 22. PostgreSQL integration tests

The latest chat run passed **59/59** PostgreSQL tests, zero failures/cancellations/skips/TODOs: native 10,482.0935 ms, command 10,820.847 ms. This includes clean and populated-016 upgrades, preserved authentication/private data and preferences/jobs, raw constraints, owner/administrator deletion, history/read boundaries, owner revocation, exact idempotency, capacity, audit rollback, private concealment, canonical blocking races and actual restricted-role positive/negative checks. Test sessions are independent PostgreSQL connections with deterministic database synchronization; mocks do not replace integration coverage.

The first migration test run retained one test-helper failure: its snapshot identifier guard rejected the pre-existing camel-case `rateLimit` table. Correcting that guard preserved every existing-state hash assertion. The initial full chat run then caught the real numeric history ordering defect; two new test expectations were also aligned with the approved existing-membership denial and manager-only member listing contract while retaining duplicate-row and private-read-state assertions. The later private CAS disclosure and deleted-capacity regressions remain in the passing current suite.

## 23. Regression tests and commands

Baseline before migration 017: 1,222 unit tests, 269 private-messaging PostgreSQL tests and 67 realtime PostgreSQL tests passed; lint and all existing type checks passed. The same **269 + 67 PostgreSQL regressions passed with 017 applied**, zero failures/cancellations/skips/TODOs (native 166,892.9675 ms / 28,838.9258 ms; command 166,966.3139 ms / 29,230.6430 ms). Tests cover existing authentication, guardian arrangements, private/direct/supervised messages, unread/read state, restrictions, blocking, pagination, recovery, typing, presence, receipts, push/email and readiness.

The supported `messaging:test:browser` and `realtime:test:browser` aliases passed **20/20 and 17/17** tests using installed Edge and isolated production-built services. Zero failures/cancellations/skips/TODOs. Messaging native duration 83,020.5594 ms / command 83,370.0142 ms; realtime native 51,134.6171 ms / command 51,468.1320 ms. The suites retain authentication rate-limit waiting, native offline/service-downtime checks, private DOM/draft clearing and privacy assertions. No browser assertion or application timing was weakened. Owned ports 3100/3101 were verified free between suites. The separately named specialist browser aliases were not all rerun; the two requested regression aliases and the full unit/PG coverage are the executed scope.

Exact command arrays, exit statuses, native logs and wall times are retained under ignored `dist/ts-chat-001/*.command.json` and corresponding logs. The executed command set includes:

| Command | Current result / scope |
| --- | --- |
| `npm test` | PASS, 1,321 unique tests |
| `npm run chat:test` | PASS, 99; subset repeated explicitly |
| `npm run messaging:test` | PASS, 542; subset repeated explicitly |
| `npm run realtime:test` | PASS, 474; subset repeated explicitly |
| `npm run lint` | PASS |
| `node node_modules/typescript/lib/tsc.js --noEmit --incremental false` | PASS, global types |
| `npm run messaging:typecheck` | PASS |
| `npm run realtime:typecheck` | PASS, server and server tests |
| `npm run realtime:client:typecheck` | PASS |
| `npm run chat:typecheck` | PASS |
| `npm run perf:typecheck` | PASS |
| `npm run chat:test:db` | PASS, 59 |
| `node --import tsx --test --test-concurrency=1 tests/integration/messaging-*.test.ts` | PASS, same 269 assertions as the messaging DB alias, serialized to respect the known 512 MiB parallel-runner limit |
| `npm run realtime:test:db` | PASS, 67; serialized existing alias |
| `npm run db:migrate` with explicit task-only development URL | PASS, all 17 migrations; no normal database |
| `npm run chat:seed:local` | PASS, first/rerun; collision and wrong-password refusals passed |
| `npm run build` | PASS after the narrow existing helper typing fix |
| `npm run realtime:build` | PASS |
| `npm run messaging:test:browser` | PASS, 20 |
| `npm run realtime:test:browser` | PASS, 17 |

The passing benchmark command was `node --import tsx benchmarks/chat-rooms.ts --accounts 100000 --rooms 1000 --memberships 100000 --messages 100000 --high-load --max-accounts 100000 --max-rooms 1000 --max-memberships 100000 --max-messages 100000 --output dist/chat-room-benchmark/large-v1.json`. Unit/type/build checks overlapped only the earlier account seed phase; no other test/load controller ran during canonical query sampling or EXPLAIN. Browser regressions started after benchmark schema/pool cleanup and source verification completed.

The existing controlled **performance smoke passed** using a new nonce-owned small fixture (100 synthetic accounts, 200 conversations, 2,000 initial messages), genuine HTTP credential admission and the production build above. Ten users remained connected throughout the ten-second measured window. All 20 offered messages committed in-window, with all 20 rows independently verified; zero duplicate/missing/out-of-scope messages, unauthorized deliveries, unread discrepancies, delivery/typing/reconnect failures, assertion failures or unexpected HTTP failures. The 30 setup admission rejections were handled by the existing HTTP pacing and are reported separately from the measured window, which had zero admission rejections. This short private-messaging regression is not a new group-chat capacity test.

Exact smoke commands:

```sh
node --import tsx benchmarks/performance/cli.ts seed --profile small --seed ts-chat-001-smoke
node --import tsx benchmarks/performance/cli.ts run --scenario smoke --profile small --run fb36b17d-aaf1-4484-aed0-5c91bc56974a --ramp-seconds 2 --steady-seconds 10 --down-seconds 1 --messages-per-second 2 --output ts-chat-001/smoke-v1
node --import tsx benchmarks/performance/cli.ts cleanup --run fb36b17d-aaf1-4484-aed0-5c91bc56974a
```

The UUID identifies only this now-cleaned fictional test run; a manual rerun must use its newly returned owned UUID. Seed/run/cleanup command durations were 12,164.0003 / 52,831.8655 / 2,361.1652 ms. The report duration was 50,553.1065 ms including setup/teardown; genuine HTTP admission preparation took 34,255.4910 ms. Observed send p95/p99 was 91/116 ms and socket delivery 84/112 ms; these tiny local samples do not overturn the TS-RT-014 capacity findings. Source/build runtime verification passed with identical manifest SHA-256 `e71f588ce876c0c3d9a3a877a93cdb86c80a4583d2e787b22c85d46fd4fa65ea`. Report: `dist/performance/ts-chat-001/smoke-v1/result.json`.

Both owned service children exited gracefully without forced termination, all listeners were released, and watchdog/lease cleanup completed. The exact nonce-owned performance schema was then removed successfully. Existing performance fixture web notification flags use fictional local configuration, with delivery workers/provider credentials absent; no external provider was called. Docker performance telemetry was explicitly unconfigured because the existing optional collector requires its earlier ticket's label; no container CPU/memory time series is claimed. Independent final cgroup/ownership cleanup checks below passed.

## 24. Production builds

Both current production builds passed: web command 10,721.7590 ms and realtime command 2,499.8131 ms. Web BUILD_ID is `0ft9j3TT8MdM7cR5ZBBKo`. No new chat routes appear. The first unchanged baseline build failed fetching existing Google Fonts in the restricted network; the network-enabled retry compiled but exposed pre-existing `benchmarks/performance/browser.ts` type-inference errors. An explicit `BrowserContext` annotation resolves that issue without changing behaviour or assertions. Failed attempts remain separate; no build/type check was suppressed.

## 25. Senior security review

Review covers ownership, moderator escalation, admin content separation, supervision denial, current owner revocation, history boundaries, least privilege and no notification fan-out. Three independent reviews and the final source review found no open P0/P1 issue.

| Severity | Finding and disposition |
| --- | --- |
| P0 | None identified. |
| P1 | Numeric bigint history ordering used a text-cast alias: fixed by qualified numeric ordering; concurrent numeric-order PG regression passes. |
| P1 | Membership CAS could precede authorization and distinguish private-room state: authorization now precedes CAS; private/missing/revoked variants retain generic unavailability; PG regression passes. |
| P2 | Deleted ordinary member could retain a capacity slot: protected-identity manager removal with CAS now frees the slot without erasing authorship; PG regression passes. |
| P2 | Counter-only room updates repeated configuration validation: guarded fast path preserves version/time while avoiding redundant trim/SPI work. |
| P2 | Redundant deferred owner check on every membership mutation: removed; deferred room creation plus immutable owner membership guards preserve the invariant, verified by SQL/integration tests. |
| P2 | Existing performance browser helper failed build type inference: explicit `BrowserContext` typing fixes the baseline error, with both production builds passing. |
| P3 | Future external room summaries must deliberately project internal metadata, rather than serialize internal room records. No public endpoint exists in 001. |

Canonical block writer synchronization is retained rather than adding exclusive owner locks or changing private messaging. Raw privileged maintenance must follow that protocol or quiesce affected operations; this documented trusted-principal boundary is not an authenticated bypass.

## 26. Limitations

No public chat routes/UI/navigation/live subscriptions, invitations delivery/request workflow, content inspection, group typing/presence/unread/notifications, replies/reactions/files/video, quotas/billing or production deployment. Supervised participation remains denied. Privileged raw database maintenance must follow canonical lock protocols or quiesce affected activity; application authorization does not claim RLS or constrain a database superuser. Future external room summaries must deliberately project internal metadata rather than serializing unrestricted internal records.

## 27. Assumptions and product defaults

Tutor default capacity 30/max100, platform default500/max10,000; owner occupies one slot; defaults private/draft/adults/all-members; platform owner-only posting is invalid; new/rejoined history begins at the membership boundary; admin ordinary participation is denied in 001. These conservative initial defaults and supervised/block/content-inspection/ownership recovery policies require product review when expanded; they are not silent approvals of later functionality.

## 28. Manual local verification

Follow [local verification](chat-rooms.md#local-fixtures-and-verification). Use a dedicated disposable chat test/development database, privately supplied URL/password and production-disabled providers. Run `chat:typecheck`, `chat:test`, `chat:test:db`, then the guarded seed twice and inspect database counts/room cases. These rooms have no public UI in this ticket. Use the actual server service/opaque actors for future authenticated operations; never fabricate a client role/owner or enable normal accounts through a fixture shortcut.

## 29. Acceptance evidence

| Criterion | Status | Concrete evidence |
| --- | --- | --- |
| AC-001 Additive foundation migration | PASS | 017 and clean PostgreSQL migration test |
| AC-002 Earlier migrations unchanged | PASS | Starting commit/diff and migration preservation tests |
| AC-003 Existing account/private data preserved | PASS | Populated 016 hash comparison and existing 336 PG regressions |
| AC-004 Platform ownership | PASS | Platform creation/creator-deletion integration cases |
| AC-005 Eligible tutor ownership | PASS | Ownership integration and policy creation matrix |
| AC-006 Unverified tutor denied | PASS | Policy and actual repository rejection |
| AC-007 Tutor role alone insufficient | PASS | Missing/unknown/restricted profile vectors |
| AC-008 Three visibility modes | PASS | Public join, manager approval/private admission and concealment tests |
| AC-009 Audience independent from visibility | PASS | Crossed audience/visibility policy vectors and repository checks |
| AC-010 Private rooms concealed | PASS | Missing/private/CAS variants all generic unavailable |
| AC-011 One ownership authority | PASS | Immutable room owner, no owner membership role |
| AC-012 Membership independent from ownership | PASS | Owner slot/leave and moderator escalation tests |
| AC-013 Duplicate membership prevention | PASS | Composite PK and raw/canonical duplicates |
| AC-014 Room-scoped moderators | PASS | Posting/moderation/other-room/owner boundaries |
| AC-015 Transactional capacity | PASS | Room lock plus database guarded active count |
| AC-016 Concurrent final-slot joins | PASS | Independent sessions, deterministic blocking and one accepted slot |
| AC-017 Lifecycle validation | PASS | All administrator transitions, owner transitions and SQL state checks |
| AC-018 Posting modes | PASS | All-members/moderator/owner mode policy and database cases |
| AC-019 Tutor cannot override suspension | PASS | Owner denied; administrator-only transition path |
| AC-020 Immediate owner eligibility effect | PASS | Six owner revocation cases and concurrent profile/account mutation |
| AC-021 Deleted account authorship preserved | PASS | Protected owner/ordinary member deletion and capacity recovery tests |
| AC-022 One row per room message | PASS | Exact persisted row counts; no per-member fan-out |
| AC-023 Concurrent numeric ordering | PASS | Sixteen independent sends, exact numeric sequence/order assertions |
| AC-024 Client idempotency | PASS | Same-key concurrent replay and changed/cross-room key conflict |
| AC-025 Efficient monotone private cursor | PASS | One membership cursor, concurrent monotonic updates and future/gap rejection |
| AC-026 Rejoin history boundary | PASS | Reset boundary/read/role/generation; prior body access denied |
| AC-027 Unsupported child/unknown groups denied | PASS | Missing/under-18/unknown/supervised unit and PG vectors |
| AC-028 Guardian links grant no room access | PASS | Linked guardian/child group-denial tests |
| AC-029 No new private-message initiation right | PASS | Shared room does not permit tutor private initiation |
| AC-030 Protected identities reused | PASS | Existing identity FKs and deletion cases |
| AC-031 No duplicated personal profiles | PASS | Four-table column/FK review; narrow projections and audit allowlist |
| AC-032 Atomic auditable management | PASS | Created/status/member audit, rollback and immutable metadata tests |
| AC-033 Server authorization | PASS | Opaque actor/service boundary, current DB checks and forged-field rejection |
| AC-034 Restricted privileges | PASS | Positive narrow writer; denied secrets/private bodies/history rewrites; PUBLIC revokes |
| AC-035 Private messaging unaffected | PASS | Existing 269 messaging + 67 realtime database regressions with 017 |
| AC-036 No private notification fan-out | PASS | Group persistence leaves existing push/email job counts unchanged |
| AC-037 Guarded six-room local seed | PASS | Actual 5-account/14-room first/rerun, collision/password refusal and zero jobs/sessions |
| AC-038 Clean/populated upgrade | PASS | Empty schema and nonempty 016 upgrade with complete existing-state fingerprints |
| AC-039 Unit/PG integration | PASS | 99 chat unit / 59 chat PostgreSQL; full unique unit total 1,321 |
| AC-040 Applicable regressions/builds | PASS | Units/types/lint/336PG/both builds; 20+17 browser tests; real-HTTP 10-user smoke and exact cleanup |
| AC-041 Representative query plans | PASS | Actual 100k/1k/100k/100k rows; 84 plans, unchanged source, zero jobs and owned schema/pool cleanup |
| AC-042 Complete documentation | PASS | Architecture, permission/default/limit guides, full file inventory, exact executed results and this 45-row evidence matrix |
| AC-043 No unfinished public interfaces | PASS | No app pages/routes/actions/navigation/socket additions |
| AC-044 No extra production infrastructure | PASS | Existing pool/auth/transport; no dependencies or Railway services added |
| AC-045 Ready for management ticket | PASS | Executed foundation gates passed; no open P0/P1; bounded TS-CHAT-002 recommendation below |

## 30. Readiness for TS-CHAT-002

**Ready for TS-CHAT-002 administrator metadata management implementation and senior developer review.** All foundation gates above passed; there are no open P0/P1 findings. Build management over the current authenticated internal service, retain private-room concealment/CAS/audit and status/owner safeguards, and explicitly project response fields. Administrator metadata authority does not grant body inspection. Future endpoints still need request/session/CSRF validation and their own integration/security review. This foundation is not a completed chat product or production-capacity certification; supervised participation and future transport/notifications remain unavailable.

## 31. Final resource cleanup and review state

The guarded final audit/cleanup passed at **10:03:02 UTC on 17 December 2026**, command 6,662.3144 ms. Before stopping the container, each of five task-only databases had zero other clients and zero test/performance fixture schemas. The synthetic development fixture had exactly five accounts/fourteen marked rooms and no foreign accounts, sessions or notification jobs. All audit pools closed before the one exact task-container stop. Its cgroup recorded **zero OOM kills**.

The task container and its known anonymous volume are absent; task database port 64871 and application test ports 3100–3102 are free. No test/load controller remains. All five original containers retain their initial IDs, running/stopped states, start times and CPU/memory/shared-memory settings, with all other resource fields unchanged across cleanup. Four were running and the original MySQL container was already stopped. The cached PostGIS image remains. No process kill, image deletion, explicit volume deletion, prune or arbitrary resource removal was used; Docker AutoRemove handled the owned container volume. No database operation ran after container shutdown.

Evidence: `dist/ts-chat-001/final-teardown-v1.{before,result}.json` and command/log files. The temporary helper was typechecked and independently reviewed; its Windows path regex and quoted PostgreSQL result aliases were corrected before first execution. All changes remain uncommitted on the starting branch, ready for review. No remote push, deployment, normal database reset, real account/credential modification or real notification occurred. Local evidence files are ignored; do not commit their private fixture credentials or generated datasets.

Final file review passed for all 25 changed/new files: strict UTF-8, no NUL/trailing whitespace, 40 local file links resolving, clean `git diff --check`, unchanged starting HEAD and no earlier migration changes. The independent final evidence audit confirmed all 45 acceptance rows exactly once, every recorded final command exit zero, unchanged non-document source since the large benchmark, verified smoke runtime and free test ports without any further database operation. Evidence: `final-file-review-v1.*` and `final-evidence-v1.*` under `dist/ts-chat-001/`.
