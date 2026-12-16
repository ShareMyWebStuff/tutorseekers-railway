# TS-RT-014 — Performance, load testing and production readiness

This handover records the local engineering exercise on 16 December 2026. The numerical ledger and final workload-scoped decision are maintained in [measured results](realtime/performance-results.md). A registered account is distinct from an authenticated concurrent connection. No production deployment, Git write, real email/push delivery or paid infrastructure operation forms part of this ticket.

## A. Executive summary

The ticket introduces a repeatable, isolated Node.js/TypeScript performance framework, bounded realtime outbound admission, private process/request/database observability and web health probes. It preserves the existing Socket.IO/PostgreSQL transport, safeguarding policies, receipt semantics and notification consent. The measured 1,000-user/50-message-per-second target failed. The workload-scoped assessment is AMBER for a controlled small launch after the documented operational gates; it does not qualify 1,000-user target capacity or 100,000 registered users.

Final verification passed 1,222 unit tests, 336 PostgreSQL tests, lint, all type checks and both production builds. Twenty-five actual workload reports retain passing, failed and partial outcomes. Ten exact generated schemas and the disposable test database container/volume were removed with all normal services preserved. Changes remain uncommitted and no deployment or real notification was performed.

## B. Architecture assessment

The [architecture assessment](realtime/architecture.md) documents the actual web, authentication, database, realtime, browser and independent notification-lane responsibilities. PostgreSQL remains authoritative for permissions, message sequence/idempotency, private read state, exact receipts, recovery and notification leases. Socket signals contain no message body. One dedicated LISTEN connection is shared per realtime process; connected browser users do not each reserve a database connection.

Live typing/presence and explicit recipient iteration remain process-local. Independent listeners can distribute durable signals to multiple realtime instances, but that is insufficient to certify full feature parity across replicas. Keep a single realtime replica for the complete current product until activity distribution and transport routing have been designed and verified.

## C. TS-RT-001 through TS-RT-013 coverage

The [historical coverage matrix](realtime/architecture.md#ts-rt-001013-evidence-matrix) distinguishes implementation and local verification from partial/unverified boundaries. Historical test totals are not added together or counted as this ticket's load execution. The unexplained unrelated-draft caret observation from TS-RT-013 remains open; subsequent unchanged passing runs do not establish a fix.

## D. Files created and modified

| Area | Files and purpose |
| --- | --- |
| Performance framework | `benchmarks/performance/`: configuration/guards, deterministic seeding, actual HTTP/Socket.IO clients, mixed traffic, history, sessions/two-instance recovery, fake notifications, browser exercise, SQL capture/plans, process ownership, resource/telemetry capture, provenance and aggregation |
| Realtime production | `realtime/src/observability.ts`, `connections/slow-consumer.ts`, connection/socket/server integration, optional pool-diagnostic getter |
| Web production | `shared/server/web-observability.ts`, `src/instrumentation.ts`, authentication-pool and fixed messaging API observers, `src/lib/health.ts`, `/api/health/live` and `/api/health/ready` |
| Verification | `tests/performance-*.test.ts`, observer/slow-consumer/web tests and strengthened fresh-ticket client regression; strict `tsconfig.performance.json` |
| CI/tooling | `.github/workflows/verify.yml`, manually dispatched `performance.yml`, package commands and documented optional environment flag |
| Documentation | This handover; `docs/realtime/{architecture,performance-testing,performance-results,production-readiness,runbook}.md`; README entry points |

Private generated credentials and ignored execution artifacts are excluded from repository changes and public CI artifacts.

<details>
<summary>Full changed-file inventory (66 files)</summary>

```text
.env.example
.github/workflows/performance.yml
.github/workflows/verify.yml
README.md
benchmarks/performance/browser.ts
benchmarks/performance/cli.ts
benchmarks/performance/client.ts
benchmarks/performance/config.ts
benchmarks/performance/context.ts
benchmarks/performance/database-pause-child.ts
benchmarks/performance/metrics.ts
benchmarks/performance/notification-load.ts
benchmarks/performance/notification-scenario.ts
benchmarks/performance/plans-scenario.ts
benchmarks/performance/reliability.ts
benchmarks/performance/report.ts
benchmarks/performance/resilience.ts
benchmarks/performance/runner.ts
benchmarks/performance/runtime-manifest.ts
benchmarks/performance/safety.ts
benchmarks/performance/seed-model.ts
benchmarks/performance/seed.ts
benchmarks/performance/service-child.ts
benchmarks/performance/sql-plans.ts
benchmarks/performance/telemetry.ts
docs/realtime/architecture.md
docs/realtime/performance-results.md
docs/realtime/performance-testing.md
docs/realtime/production-readiness.md
docs/realtime/runbook.md
docs/realtime/ts-rt-014-executed-commands.json
docs/ts-rt-014-handover.md
package.json
realtime/src/auth/store.ts
realtime/src/connections/connection-manager.ts
realtime/src/connections/slow-consumer.ts
realtime/src/database.ts
realtime/src/observability.ts
realtime/src/server.ts
realtime/src/socket.ts
shared/server/web-observability.ts
src/app/api/health/live/route.ts
src/app/api/health/ready/route.ts
src/instrumentation.ts
src/lib/auth.ts
src/lib/health.ts
src/lib/messaging/api-runtime.ts
src/lib/messaging/api.ts
src/lib/messaging/transactions.ts
tests/integration/messaging-transaction-settings.test.ts
tests/performance-browser.test.ts
tests/performance-framework.test.ts
tests/performance-history.test.ts
tests/performance-notification-boundary.test.ts
tests/performance-reliability.test.ts
tests/performance-report.test.ts
tests/performance-resilience.test.ts
tests/performance-runtime.test.ts
tests/performance-seed.test.ts
tests/performance-telemetry.test.ts
tests/performance-verification.test.ts
tests/realtime-client-auth.test.ts
tests/realtime-observability.test.ts
tests/realtime-slow-consumer.test.ts
tests/web-observability.test.ts
tsconfig.performance.json
```

</details>

## E. Defects discovered

The review identified unbounded application outbound admission for stalled sockets and absent aggregate web/realtime operational visibility. Framework review also found misleading success/duration possibilities after abort, outcome/HTTP denominator mistakes, early rejection leaving preparation work alive, unsafely broad output-directory creation and a notification setup assumption that one cancelled candidate must yield a lease. Each is tracked separately from existing production functionality. The seed diagnosis and any measured database findings are recorded with their original failed artifacts in [results](realtime/performance-results.md).

## F. Defects resolved

Outbound writes now check prospective packet/byte watermarks through the existing connection lifecycle. Only the stalled peer is retired, and normal fresh-ticket recovery remains available. Fixed-label observers use existing pool/state getters without content, SQL parameters or member labels. Readiness coalesces physical database probes even after an HTTP timeout. The framework settles preparation workers, bounds IPC/process/ledger/output state, preserves failed/partial results, distinguishes configured/observed duration and verifies exact persistence/current unread state independently of successful HTTP responses. Correctness assertions and product permission/rate policies are retained.

## G. Database improvements and migrations

Actual production SQL capture and sanitized EXPLAIN ANALYZE/BUFFERS support evidence-led review. Write samples use rollback-only transactions and estimated standalone plans. Existing cursor pagination, composite/partial indexes, atomic ordering and leased queue coordination remain the foundation. No index is justified merely by a tiny-table sequential scan. Any final query change, measured effect or new migration must be listed in [results](realtime/performance-results.md); operational instrumentation itself requires no schema change. Three static transaction-local timeout calls were combined into one SELECT set_config call, preserving all three values and every authority/lock/retry boundary. This removes two driver round trips per transaction and six across the successful send path’s three existing transactions. A real PostgreSQL regression pins one connection and verifies restoration after commit, SQL-error rollback and subsequent reuse.

## H. Performance improvements

The new outbound watermarks bound application admission rather than certifying total kernel/library memory. Private metrics make request/pool/loop/queue constraints observable. The harness exposes bounded before/after sampling, realistic permission checks and actual production-build provenance. No unmeasured speedup or capacity estimate is presented as a benchmark result.

## I. Actual benchmark results

See the [executed measurements and target table](realtime/performance-results.md). Each recorded workload identifies the dataset, actual users, achieved throughput, duration, p50/p95/p99, error/admission categories, correctness scope and resource evidence. Failed executions remain part of that ledger. External provider acceptance/delivery and live Railway behavior are separate unverified boundaries.

## J. Before and after comparisons

The clean starting commit is `0ec1ef56c15c3ecf8c347b7349ba124c3eba9765`; its web BUILD_ID is `ydaWawvQQpCT8sRr7I6NP`. Baseline tests/builds ran before runtime changes. Later reports hash the actual Next server/static artifacts, compiled realtime code, harness and dirty source before and after execution. The earliest ten-user smoke recorded commit/BUILD_ID only and must not be retroactively assigned stronger byte-hash provenance. Equivalent-profile comparisons and their mutation/cache/resource limits belong in the results ledger.

## K. Maximum demonstrated concurrent users

The largest observed count was 1,000: a 60-second idle run passed, and a 900-second active run held all connections but missed load objectives and aborted part of its final verifier. The 500-user/eight-CPU active run reconciled all 3,000 commits over 120 seconds and passed latency checks, but failed the strict 25/s lower bound at 24.99027/s. These distinct observations are not an unconditional passing 1,000-user traffic-capacity claim. The 5,000-user option was not executed.

## L. Maximum demonstrated message throughput

The highest completely reconciled short-run rate was 48.50856 commits/s in the 15-second burst plus tail; its 200/s objective and several latency gates failed. The 900-second target observed 48.32222 accepted responses/s in-window, but combined final correctness was incomplete, so its verified completed rate stays null. The eight-CPU 500-user case completed 24.99027/s with all latency/correctness checks passing and the strict 25/s rate gate failing. Offered rates, in-window acceptance and completed rates remain separate in [results](realtime/performance-results.md).

## M. Database connection requirements

The [connection budget](realtime/production-readiness.md#database-connection-budget) gives `10 × web processes + Σ(realtime shared pool + one listener + two per enabled notification lane)`, plus migration/operator/other connections and headroom. Defaults yield 16 configured application slots for one web/realtime pair, or20 with both lanes. Rolling overlap must count both generations. Actual pool usage is recorded separately; registered/concurrent users do not multiply those maxima directly.

## N. Memory and CPU observations

The initial host had 12 logical CPUs/64GiB, while its Docker VM exposed approximately2GiB shared with existing services. The task database initially used two CPUs/512 MiB. After measured CPU saturation, only that disposable container was raised to eight CPUs; memory stayed 512 MiB and normal services were preserved. These are test constraints, not Railway production sizing. Reports distinguish controller, each application instance and optional exact-owned-container resource samples. CPU percentages are relative to one core and can exceed100. Short peaks or passing smoke do not establish an absence of long-term leaks.

## O. Notification worker capacity

The fresh 1,000-recipient exercise used 1,005 canonical source messages, encrypted/VAPID push registrations and two independent processor owners per channel. Default-policy drainage completed 1,957 logical batches in 67.931 seconds (28.80877/s), with all queues empty and one abandoned lease per lane recovered. Setup took 181.132 seconds; controlled scheduling advanced 170 seconds. Fake push recorded 998 physical requests/995 accepts and email 999/995, with retry/permanent/timeout controls. This is a bounded mixed-failure drainage measurement, not sustained arrival capacity or external inbox/device delivery. The strengthened held-provider interval was separately verified on a fresh SMALL fixture after final review; it is not retroactively assigned to the earlier large run.

## P. Railway deployment requirements

The [deployment guide](realtime/production-readiness.md) and [runbook](realtime/runbook.md) cover process commands, public build inputs versus private secrets, restricted roles, migration order, listener pooling, readiness, shutdown, backups/restore and rollback. Official documentation checked during this exercise identifies a1January2027 cutoff for legacy per-service Config as Code. An authorised operator must reconcile the actual environment and migrate its configuration; this ticket performs no live cutover or infrastructure apply.

## Q. Outstanding configuration

Verify live service variables/grants, stable notification encryption/HMAC/VAPID keys, provider/domain/webhook setup, essential readiness probes, continuous alerts/owners, resource/connection limits, backup policy and an isolated restore drill. Source documentation does not establish that those external controls exist. Keep optional provider lanes disabled until their configuration and separately authorised external checks are complete.

## R. Outstanding risks

The explicit P0–P3 issue register and GREEN/AMBER/RED decision are in [results](realtime/performance-results.md). The executed 1,000-user target missed latency/rate objectives and its final verification was blocked. Full-hour stability, live platform behavior and provider delivery remain separate unverified boundaries. Full realtime replication requires additional activity/routing work. The caret observation remains unresolved rather than concealed by aggregate passing checks.

## S. Exact commands and test results

The [sanitized executed-command catalog](realtime/ts-rt-014-executed-commands.json) preserves actual argv, exit statuses and wall time, including failed/repeated attempts, without environment values or test data. Original command metadata and native test logs remain under ignored `dist/ts-rt-014/`; each workload report under `dist/performance/` includes its exact CLI arguments, command hash and runtime manifests. [Measured results](realtime/performance-results.md) list the final test totals and failure explanations. GitHub Actions definitions were reviewed locally; no hosted CI execution is claimed.

## T. Repeating locally

Follow [performance testing](realtime/performance-testing.md) from a locked install and production builds using only the dedicated disposable loopback database. Seed the required profile, retain its run identifier, select explicit ceilings/high-load opt-in, execute scenarios serially, retain failed reports and clean each exact nonce-owned schema after stopping its processes. Never reuse production credentials, attach to live Railway, disable constraints or invoke real providers. The browser scenario requires an installed supported browser and the realtime URL at web build time.

## U. Future scaling actions

Resolve the measured bottleneck first; repeat equivalent workload/profile and compare pool wait, query plans, event-loop delay, CPU/RSS, error rates and exact consistency. Validate target duration and a full-hour soak on an explicitly authorised representative staging runner. Before multiple realtime replicas, implement and verify shared ephemeral activity plus supported routing. Consider another broker only when durable listener/fanout/recovery measurements justify it. Retain bounded queues, admission and conservative notification uncertainty across every scaling step.
