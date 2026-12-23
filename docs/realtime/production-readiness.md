# Production readiness and Railway operation

Use this with the [architecture](architecture.md), [runbook](runbook.md), [performance method](performance-testing.md) and [actual results/issue register](performance-results.md). A passing build or a large registered-account dataset is not proof of 1,000 concurrent users, sustained throughput or external delivery. The final readiness decision must be scoped to the workload demonstrated in those results.

## Actual deployment configuration

The repository has one legacy/reference Railway manifest, [`railway.realtime.json`](../../railway.realtime.json): Railpack, `npm run realtime:build`, `npm run realtime:start`, one replica, `/ready`, 30-second deployment health timeout, on-failure restart policy with ten retries, and ten seconds draining. It defines no database or web service and performs no migration. No live Railway project, resource limits, secrets, backup schedule or deployment health has been inspected or changed by this work.

| Service | Build/start | Essential configuration | Health responsibility |
| --- | --- | --- | --- |
| Web | `npm run build` / `npm start` | Same application `DATABASE_URL`, public `BETTER_AUTH_URL`, stable `BETTER_AUTH_SECRET`, optional existing Google credentials; public realtime origin before build | `/api/health/live` process liveness; `/api/health/ready` bounded existing-pool database reachability |
| Realtime | `npm run realtime:build` / `npm run realtime:start` | `NODE_ENV=production`, injected `PORT`, exact public web `REALTIME_ALLOWED_ORIGINS`, same database; preferably restricted principal | `/health` process liveness; `/ready` required database schema/grants and subscribed listener |
| Push lane | Same realtime process | Explicit valid push configuration and separate optional restricted database URL | `/push/ready`; failure does not turn ordinary realtime readiness red |
| Email lane | Same realtime process | Explicit Resend sender/key, stable address HMAC, trusted application URL and optional restricted database URL | `/email/ready`; failure does not turn ordinary realtime readiness red |
| PostgreSQL/PostGIS | Existing approved database service | Supported extensions, migrations, least-privilege grants, measured storage/CPU/connection budget and restore procedure | Database-specific health and external monitoring |

Root public browser values are build inputs: changing `NEXT_PUBLIC_REALTIME_URL` requires a new web build. No secret belongs in `NEXT_PUBLIC_*`. Realtime needs neither Better Auth nor Google secrets. Email links additionally reuse `BETTER_AUTH_URL` on the worker. See the existing [complete realtime variables](../realtime.md#environment-variables), [push ownership](../browser-push-notifications.md#configuration) and [email ownership](../message-email-notifications.md#configuration-and-service-ownership); do not combine worker-only secrets with browser configuration.

## Railway configuration transition

Verified against official documentation on **16 December 2026**: Railway has deprecated per-service Config as Code. Existing legacy files stop being read on **1 January 2027**; new services cannot opt into that mechanism. The current JSON remains useful as a settings inventory, not a claim that a new service will apply it. Plan the existing environment's migration before that cutoff. [Configuration reference](https://docs.railway.com/config-as-code/reference)

The replacement is project/environment Infrastructure as Code. For an authorised operator, the documented migration previews the authoring file before writing it, then separately cuts over the service's stored Config File path. Preview the resulting environment plan and retain every intended service/volume; an apply can delete omitted resources. Do not delete the legacy repository file while the service still points to it. This ticket performs no CLI login, import, cutover, plan/apply, service creation or billable change. Actual project ownership and secrets must be reconciled before preparing a deployable IaC specification. [Migration procedure](https://docs.railway.com/infrastructure-as-code#migrating-from-config-as-code)

## Database connection budget

The actual web singleton pool has maximum **10 per Node process**. Each realtime process has a configurable shared authentication/messaging/maintenance pool `P`, default **5**, bounds 1–20, and **one dedicated LISTEN client**. Enabled push and email add independent pools of **two each**. They are colocated worker lanes; do not count them twice as separate service replicas.

```text
configured application slots
  = 10 × W
  + Σ for each realtime process (P + 1 + 2 × pushEnabled + 2 × emailEnabled)

required database budget
  ≥ configured application slots
  + migration clients + administrative/other clients + reserved headroom
```

`W` counts actual web Node processes, including old/new processes during a rolling deployment. Count overlapping realtime generations too. A one-web/one-realtime topology has 16 configured slots without the notification lanes or 20 with both, before reserves. Two overlapping complete generations with both lanes require 40 application slots. These are configured maxima, not always-open connections or user-capacity measurements.

For illustration only, 20 application slots plus one migration client, two operator clients and ten reserved slots require 33. Select real headroom against the actual database `max_connections`, other services, memory and observed acquisition wait. The isolated TS-RT-014 database's configured maximum of 100 is not evidence that production has that limit. An external pooler has separate frontend/backend limits; retain a direct/session-preserving LISTEN URL rather than treating transaction pooling as a listener solution.

## Candidate deployment profiles

These are test/deployment planning profiles, not measured Railway sizing or pricing. Keep application/database latency low by placing the initial services near the database. Scale only after examining the actual result, query plans, pool wait, CPU, RSS and event-loop delay.

| Intended concurrent users | Initial candidate topology | Gate before claiming support |
| --- | --- | --- |
| Controlled launch / smoke | One web, one realtime, default bounded pools; enable notification lanes separately | Authenticated correctness, cleanup, health and restore/configuration checks |
| 100 | Same candidate; default pool budget remains independent of users | Small profile verified 100 steady connections/60 seconds/600 committed messages with zero discrepancies; larger-profile support remains a separate gate |
| 500 | Same application build; database CPU profiles measured separately | Eight-CPU/120-second exercise verified 3,000 commits and latency checks; strict 25/s throughput remained FAIL at 24.99027/s |
| 1,000 | Candidate selected from measured lower-load results; no automatic pool/replica increase | Held 1,000 connections/900 seconds, but target latency failed, 1,485 offers were shed and final correctness/throughput verification was incomplete |
| 5,000 | Optional explicitly enabled capacity experiment, not default launch configuration | Safe resource ceilings and a supported activity/routing topology; current per-process resource caps are not proof |

Increasing realtime replicas is not currently a complete horizontal-scaling solution. Durable signal reception, ephemeral typing/presence state and HTTP polling affinity must be assessed separately. Railway currently documents no sticky sessions. Resolve that with a tested design before enabling multiple randomly routed realtime replicas. [Scaling constraints](https://docs.railway.com/deployments/scaling)

The matched 500-user exercises used the same application build, medium profile and configured 25 offered messages/s for 120 seconds, with database memory fixed at 512 MiB:

| Database CPU limit | Verified commits | Shed offers | Completed messages/s | Send p95 |
| --- | ---: | ---: | ---: | ---: |
| 2 | 2,145 | 855 | 17.19653 | 4,632 ms |
| 8 | 3,000 | 0 | 24.99027 | 174 ms |

At eight CPUs, p95 list/history/unread/socket delivery were 87/98/60/157 ms; socket delivery p99 was 293 ms. All measured latency checks passed and correctness discrepancies were zero. Overall throughput remains **FAIL** against the unchanged strict 25/s lower bound, which includes tail-drain duration. This is a resource-profile comparison, not a code-speedup claim; fixture writes accumulated between runs. The 1,000-user idle pass is connection evidence without message traffic. Exact artifacts are `candidate/500-v1`, `candidate/500-cpu8-v1` and `candidate/idle-1000-v1` under `dist/performance`.

The completed `candidate/target-1000-v1` run maintained min/max 1,000 connections for 900 seconds. Its p95 send/list/history/unread/socket-delivery/receipt values were **1,817/1,395/1,398/1,413/1,468/2,814 ms**, all failing their objectives. Socket-delivery p99 **1,926 ms** and typing p95 **27 ms** passed. Of 45,000 offered sends, 1,485 were shed; 43,515 successful send responses had matching persisted rows. There were zero unexpected failures among 60,044 steady HTTP requests.

Overall result remains **FAIL**. Final verification reached **574,083,072 bytes controller RSS**, exceeding its **512 MiB** ceiling and cancelling 896 unread checks. Combined correctness is **NOT VERIFIED** and completed throughput is `null`; successful responses and selected persisted-row checks cannot replace the missing verification. Runtime hashes verified and children exited gracefully. The separate 1,000-account unread postcheck passed; preserve the original failure and do not upgrade it using that later check. The 100,000-user LARGE dataset has not been verified.

## Completed local functional evidence

`candidate/notifications-1000-v2` passed with 1,000 distinct recipients and 1,005 canonical source sends. Setup took 181.132 seconds; processing took 69.029 seconds, including held work and a controlled ten-second timeout. Default drainage measured **1,957 logical batches/67.930714 seconds = 28.80877/s**. All canonical queues drained; one abandoned lease per lane recovered and ten SQL-plan checks passed. Push recorded 998 physical requests (995 accepted plus one each 500/429/410); email recorded 999 physical requests/995 acceptances. These are controlled fake-provider measurements, not external delivery or a messages-per-second claim.

The large worker run's held-query observation used the earlier fence. The final post-query-await fence was independently checked by `candidate/worker-fence-small-v3`: PASS, 10.62658 seconds processing, zero idle-in-transaction observations after the query fence and all queues empty. That small regression strengthens the fence contract; it does not retroactively change the large run's observation scope.

`candidate/browser-v3` passed on Edge 159.0.4402.55 at 1440×1000 and 320×850. Each viewport paged eight times, retained at most 300 rows and recorded no duplicate/order/request/page errors. Initial render was 775.88/618.44 ms and live DOM insertion 1,017.74/1,021.92 ms. Programmatic focus plus one keystroke and horizontal overflow checks passed. Tab navigation, screen-reader behavior, focus/caret preservation and scroll anchoring were **not measured**. Failed browser predecessors remain separate evidence; this run does not resolve the historical caret issue.

`candidate/multi-instance-v1` passed three uniquely persisted/received commits with zero missing/duplicate/outsider deliveries, genuine HTTP/tickets/body proofs, stop/reconnect/restart and one-page durable recovery. `candidate/sessions-v1` passed private unread/read convergence across two independent genuine sessions and three clients representing tabs; shared-session sign-out disconnected its clients while preserving the independent session. These Node-client checks do not add rendered multi-tab UI measurements.

`candidate/resilience-v1` retained a Docker-context **BLOCKED** result alongside successful listener recovery. The authorised `resilience-v2` retry passed exact listener replacement, a confirmed **1,485.34 ms** pause of only the owned database (below the 3,500 ms budget), verified restoration/helper exit, web liveness200/readiness503 during interruption and post-recovery exact persistence/idempotency/body/event/unread checks. Runtime provenance and graceful application cleanup passed for the completed functionals. This controlled interruption is not a production disaster-recovery drill.

`candidate/burst-v1` failed throughput/latency: 200 connected users, 15 seconds, 3,000 offers, 833 exact commits, 2,167 generator deferrals, 48.50856 completed/s and 1,571 ms send p95. The generator's free-conversation/sender picker did not submit the requested 200 incoming requests/s. All 176 participant unread checks and persistence/privacy verification passed. Fourteen queue samples observed 4,214 baseline raw rows, a 5,135 peak and growth of 921; controlled recovery drained the retained fixture in 22.248 seconds/187 logical batches, reached zero and restored 176 actors' settings.

`candidate/recipient-v1` failed throughput/latency: 99 authorised tutors sent to one adult account, with 100 connections over 60 seconds. Of 1,200 offers, 1,044 committed and 156 were shed; completion was 16.24087/s with 5,119 ms send p95. All 100 unread comparisons and persistence/privacy checks passed. Samples reached nine lock waiters, 319.91% database CPU, 83–89 queued pool acquisitions and 1,312.37 ms maximum acquisition wait. Sixty queue samples grew from zero to 1,143 raw rows; recovery drained 101 logical batches in 3.037 seconds to zero and restored the recipient's preferences. Queue drainage used controlled providers/scheduling and is separate from message-load latency.

`candidate/soak-v1` completed 100 users/300 seconds with 3,000 offers and exact commits, no shedding/deferrals/errors, all 86 unread comparisons and three bounded 1,000-key persistence batches passing. Every latency gate passed: p95 send/list/history/unread/socket-delivery/typing/receipt were **97/44/54/39/88/15/127 ms**, with socket p99 **119 ms**. Overall status remains **FAIL** against the unchanged strict 10/s bound: **9.999692589 completed/s**, including 9.2284 ms tail drainage, versus 10/s in-window. Do not round that into a pass.

Sixty-one passive queue samples observed zero to 609 pending email source intents, with 271.695 ms total observation overhead and no sampling errors. Workers were disabled; drainage was **NOT TESTED**. Runtime provenance and graceful cleanup passed, with 36 application telemetry records and no resource abort. Whole-process peak RSS was controller/web/realtime **456,437,760/356,954,112/110,039,040 bytes**; database samples peaked at 81.43% CPU and 59.55% memory. These short-window/process-wide observations do not prove steady-state-only peaks or absence of long-term leaks. A full-hour soak was **NOT TESTED**.

Failed target/burst capacity and measured hot-recipient contention remain **P1** limits. The samples support investigating exact blocking chains and critical-section costs; they do not justify removing permission/ordering locks or merely enlarging the pool. A controlled small launch has an **AMBER** recommendation conditional on the operational gates and a workload that avoids the failed capacity/fan-in patterns. The evidence does not qualify 1,000 users at 50 messages/s or the 100,000-user ambition. Full-hour and long worker soaks, LARGE data and external delivery remain unverified.

## Deployment and shutdown procedure

1. Review the exact release, migration plan and measured limits. Back up using the authorised operational procedure; record rollback compatibility and verify access to the required stable secrets.
2. Apply pending additive migrations with the migration principal using `npm run db:migrate`, once in the release process. Its transaction/advisory lock serialises concurrent runners; do not use `db:reset` on existing data. Apply required narrow web/realtime/push/email grants before enabling the corresponding code.
3. If using a Railway pre-deploy command, configure the migration there with an explicit sensible timeout. It runs in a separate container with application variables/private-network access, without mounted volumes; filesystem changes are not persisted. Failure prevents deployment. Do not seed performance data in production. [Pre-deploy commands](https://docs.railway.com/deployments/pre-deploy-command)
4. Keep optional notification flags off until their domain/keys/grants/webhook/manual verification requirements are ready. Release compatible realtime and web builds with correct public origins and build-time browser configuration.
5. Verify process health and essential readiness before routing traffic. Web `/api/health/ready` returns a no-store 200/503 from one coalesced `SELECT 1`, with a one-second HTTP bound and one-second cache; it does not certify schema/authentication policy or optional providers. Realtime `/ready` requires its migrated metadata/grants and a successful listener subscription. Inspect optional lane readiness independently. Railway checks the configured path using `PORT` during deployment. Checks continue after activation unless Serverless is enabled. Verify the effective restart policy. Configure separate ongoing probes/alerts. [Healthchecks](https://docs.railway.com/deployments/healthchecks)
6. Realtime handles SIGINT/SIGTERM with a five-second global cleanup deadline. It stops admission/claims, cancels schedules, closes sockets/listener/pools, and force-closes stalled resources without erasing recoverable leases. The reference ten-second Railway drain exceeds that bound. Verify the real launch command forwards signals in authorised staging. Railway's drain is the interval between SIGTERM and SIGKILL. [Deployment teardown](https://docs.railway.com/deployments/deployment-teardown)
7. The installed Next.js self-hosting guide recommends allowing in-flight requests and `after()` work to drain on SIGTERM/SIGINT; allow the documented 10–30-second platform drain for the web service. This is distinct from realtime's own deadline. Private durable notification work belongs in PostgreSQL, not an untracked request callback.
8. Confirm authenticated two-account send/read/reconnect and privacy behavior on designated staging accounts. External email/push smoke testing requires separate authorisation; automated load tests use controlled providers only.

Local runtime provenance hashes immutable Next app/pages seeds and code, `BUILD_ID`, compiled realtime and source/harness files. With this repository's current no-adapter configuration, only the exact local `.next/server/route-cache` response-promotion directory is excluded as mutable. Adding a build adapter or changing Next's cache layout requires reviewing that boundary before reusing the evidence check; adapters can place build-time response seeds there.

## Monitoring and alert ownership

Application logs use fixed aggregate categories and no member/conversation/message metric labels. `realtime_runtime_snapshot` reports process/pool/connection/subscription/queue state without executing SQL. Worker cycle logs retain provider/result categories, retry/failure counts and backlog ages. CPU percent is process CPU relative to one core and can exceed 100 on multiple cores. Event-loop values are milliseconds over the reporting interval; a zero sample count does not establish zero delay.

Enable web aggregates explicitly with private `OPERATIONAL_METRICS_ENABLED=true`; the default is off. The 30-second `web_request_metrics`, `web_database_metrics` and `web_process_metrics` events use fixed operation/status/SQL-kind categories and bounded histograms, with existing pool occupancy, acquisition/query timing, errors, slow queries, rollbacks and process CPU/memory/loop delay. They expose no public metrics endpoint and preserve Next's signal handling. Keep access to structured operational logs restricted; raw queries, parameters, content and identities are excluded.

The completed small-profile `candidate/100-v1` result contains eight validated aggregate records, with no retention drops: two each of the web request/database/process events and two realtime snapshots. Its 100-user/60-second/600-message workload also passed runtime provenance and graceful resource cleanup. This is actual instrumentation collection evidence with optional workers disabled, not production deployment or target-load certification. [Results](performance-results.md) owns the final workload ledger.

Railway's current resource metrics include CPU, memory, network and volume usage, plus public-edge request counts/errors/response time. The dedicated metrics guide describes both summed and individual replica views; do not use an older aggregate-only note as evidence that a particular replica is healthy. Access is through authorised Railway observability, not an unauthenticated application metrics endpoint. Application business/queue metrics still need the private logs or an explicitly approved collector. [Metrics](https://docs.railway.com/observability/metrics), [logs](https://docs.railway.com/observability/logs)

Assign owners for continuous essential readiness failure, listener reconnection/saturation, persistent pool wait, growing RSS/event-loop delay, repeated transaction failures, slow-consumer disconnects and notification backlog without processing progress. Distinguish configured email delay, frequency deferral, provider Retry-After and conservative unknown reservations from a dead worker. Alert thresholds are operational configuration; this repository does not prove that alerts or a production dashboard are installed.

## Backup, restore and rollback

Choose and document RPO/RTO, retention, encryption, restricted access and regular restore drills. A persistent Docker volume is not a backup. Railway provides volume backup/restore procedures and optional PostgreSQL point-in-time recovery; availability in documentation does not establish that the intended service has either enabled. Verify the actual image/extension compatibility and restore into a separately authorised isolated destination before cutover. [Volume backups](https://docs.railway.com/volumes/backups), [point-in-time recovery](https://docs.railway.com/volumes/point-in-time-recovery)

A restore drill verifies migrations, relational counts/constraints, representative authorised reads, unread/receipt/recovery consistency and least-privilege roles before traffic. Preserve access to stable authentication, push storage and email address-HMAC keys. Rewinding a database can rewind acceptance ledgers, suppression and consent: keep notification lanes off while reconciling those states and unresolved provider outcomes. Never recreate old uncertain email with fresh UUIDs merely to restart a queue.

For binary rollback, disable optional lanes first where required, deploy compatible binaries and retain additive migrations, consent generations, source data, receipts and recovery records. Do not rewrite applied migrations, drop tables or reset preferences. A migration rollback/data restoration is a separate reviewed operation with its own recovery risk; deploying an older binary does not reverse committed writes.

## Readiness gates and outstanding actions

| Gate | Evidence required |
| --- | --- |
| Functional baseline/regressions | Exact commands/native results and source/build provenance in [results](performance-results.md) |
| Demonstrated workload | Dataset, actual connections/rates/duration, latency/error/consistency/resource measurements; untested objectives explicitly labelled |
| Continuous operation | Essential probes, private metrics/log access, alert owners and tested signal/drain behavior |
| Database recovery | Actual backup policy and successful isolated restore drill with stable keys |
| Horizontal scaling | Separate durable delivery/recovery evidence and a supported activity/transport-routing design |
| Notifications | Explicit consent/current eligibility, stable keys, restricted grants, provider setup and separately authorised external verification |
| Deployment configuration | Operator migration off legacy Config as Code before the documented cutoff, with reviewed plan preserving intended resources |
| Known continuity issue | Track the unexplained TS-RT-013 unrelated-draft caret failure; do not call a later unchanged pass a fix |

The [performance results](performance-results.md) contain the final PASS/FAIL/NOT TESTED/BLOCKED target table, severity register and workload-scoped GREEN/AMBER/RED decision. This guide does not upgrade an unmet or untested target into a production capacity claim.

Repository CI separates regular verification and isolated short correctness smoke from the manually dispatched performance exercise. Shared-runner smoke does not enforce target latency. Select long/high-load profiles explicitly and retain actual duration, achieved throughput, source/runtime hashes and cleanup evidence. A configured 900-second load or one-hour soak is not a completed measurement until its recorded execution satisfies those bounds. See the [performance method](performance-testing.md) for exact commands and safe local ownership rules.
