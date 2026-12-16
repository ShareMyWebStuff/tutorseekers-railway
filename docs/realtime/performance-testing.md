# Repeatable messaging performance tests

TS-RT-014 adds a Node.js/TypeScript controller using the repository's existing Better Auth, PostgreSQL, Socket.IO client, production notification processors and Playwright installation. It adds no runtime dependency or hosted load service. [Architecture](architecture.md), [measured results](performance-results.md), [production readiness](production-readiness.md) and the [runbook](runbook.md) describe the boundaries separately.

The [executed-command catalog](ts-rt-014-executed-commands.json) records this ticket's actual local argv, exit codes and wall times, including failed attempts. It contains no environment values or generated accounts; keep private dataset manifests and full local logs out of published artifacts.

## Prerequisites and isolation

Use Node.js 24, locked dependencies, a production web build, the compiled realtime service and a **dedicated disposable PostgreSQL/PostGIS database named `tutorseekers_performance_test`**. Never reuse an application database or production credentials. The controller rejects production mode, Railway application environment identifiers, non-loopback database hosts, database-name overrides and foreign target origins.

Only generated `perf_<run UUID>` schemas are used. A private nonce owner row and private local metadata identify each schema. Migrations are applied inside that namespace; schema constraints and triggers remain enabled. Cleanup must establish ownership and cannot adopt a public, nonempty, mismatched or replica-mode schema. Outputs and private credential material stay below ignored `dist/performance/`; linked directories and path escapes are rejected before writes. Do not upload the `datasets/` directory.

The controller owns ports **3100, 3101 and 3102** by default and refuses to start if a selected port is occupied. Normal application and database service ports are not accepted as performance HTTP targets. Each application child receives an explicit environment; production mail/push keys and Google credentials are not inherited. Real provider delivery lanes stay disabled. Worker tests inject programmatic fake providers into the real processors.

A private operator shell supplies `PERF_DATABASE_URL`; ordinary `DATABASE_URL` and `.env` are not used by dataset management. The URL must contain an explicit loopback port and the exact performance database name. Do not print passwords or copy production connection strings into reports. Existing development databases and Docker services do not need to be stopped or reset.

For example, provision a **new**, operator-owned local PostGIS container with a private generated test password, explicit loopback publication and CPU/memory limits. The initial implementation exercise used two CPUs, 512 MiB, 64 MiB shared buffers and a 2 MiB work limit because its Docker VM had approximately 2 GiB total memory shared with existing services. After measured CPU saturation, a second profile raised only that disposable container to eight of twelve available CPUs while retaining the 512 MiB limit; the normal containers and global Docker configuration stayed unchanged. Public resource reports record configured CPU cores separately from observed CPU use. These are measured test constraints, not a production sizing recommendation. The [results](performance-results.md) identify the actual configuration for each recorded exercise.

## Build and seed

From the repository root, after privately configuring the isolated database:

```sh
npm ci
npm run build
npm run realtime:build
npm run perf:typecheck
npm run perf:test
npm run perf:seed:small
npm run perf:smoke
```

Set `NEXT_PUBLIC_REALTIME_URL=http://127.0.0.1:3101` **before the web build** when measuring the actual browser scenario. This variable is embedded by Next.js. Node load clients request fresh HTTP tickets and target the configured realtime URL directly. A browser built for another realtime URL is not evidence of browser websocket behavior on these ports.

Seeding prints aggregate progress, a dataset run identifier and exact verified counts. It does not print the generated credential password, hash, signing secret, cookies or synthetic addresses. Keep the run identifier to select a dataset explicitly; otherwise the most recently successful seed is used. A failed partial seed retains its ownership record for guarded cleanup and diagnostic inspection.

| Profile | Registered synthetic users | Conversations | Initial messages | Long-history fixture |
| --- | ---: | ---: | ---: | ---: |
| SMALL | 100 | 200 | 2,000 | Small functional history |
| MEDIUM | 10,000 | 10,000 | 100,000 | At least 10,000 messages |
| LARGE | 100,000 | 100,000 | 1,000,000 | At least 10,000 messages |

```sh
npm run perf:seed:medium
npm run perf:seed:large
```

These explicit commands opt in to the corresponding larger seed. They do not run a load test. Generation uses deterministic namespaced UUIDs, bounded user/conversation batches, bulk inserts and the existing message sequence allocator with triggers enabled. The private manifest retains at most 5,000 sampled actors, rather than every database row. The distribution includes authorised adult direct conversations, supervised child/guardian arrangements, blocked/restricted controls, inactive/archived conversations, uneven activity, users without conversations, private unread positions and independent preferences. The product has no mute API; the fixture does not invent one.

Seed counts describe the initial fixture. Genuine send, read, preference and worker scenarios subsequently change its state. Reports separately record observed pre-run counts. Use a freshly seeded equivalent profile for controlled before/after comparisons, preserve the same random seed and resource limits, and record both production artifact manifests. Do not reset private read cursors or resurrect cancelled work to manufacture a cleaner result.

## Authentication and permissions

`perf:smoke` uses actual HTTP email/password sign-in. Existing admission rules remain intact, including the per-IP sign-in limit. Authentication preparation and its 429 waits are outside the steady-state message throughput window and appear separately in results.

Larger connection workloads explicitly select `--prepared-sessions`. This invokes the official Better Auth server API with each synthetic user's real stored credential hash inside the verified local fixture. It creates genuine signed sessions and checks them through the actual authentication implementation. It does not hand-insert sessions, spoof source addresses, change application rate limits or supply a fake actor resolver to the web/realtime processes. This mode measures **preauthenticated application/connection capacity, not public HTTP login throughput**.

Every socket still obtains a fresh, single-use ticket through the actual authenticated HTTP endpoint. Realtime receives no web cookie. Messaging requests use ordinary session, Origin, expected-owner, rate-limit, permission, safeguarding and database checks. Delivery/read proof is negotiated from real HTTP message-body responses; no harness-generated proof is accepted as application evidence. A configured sender budget stays below the actual 30-message/account/minute admission limit; insufficient eligible senders and 429 outcomes remain visible.

## Scenario commands

The following package commands exist. Select the matching seed profile first, or pass `--run <owned dataset UUID>` to use a retained fixture. Results default to a new timestamped directory; `--output baseline/example` selects `dist/performance/baseline/example`. Existing evidence files are not overwritten.

| Roadmap scenario | Command | Default intent |
| --- | --- | --- |
| A — Smoke | `npm run perf:smoke` | 10 actual authenticated connections; sends, persistence, unread, genuine receipt witnesses and cleanup |
| B — Normal | `npm run perf:baseline` | 100 connected users; mixed browsing, history, messages and idle users |
| C — Moderate | `npm run perf:moderate` | 500 connected users with messaging, typing, presence subscriptions and receipts |
| D — Target | `npm run perf:load` | 1,000 connections, gradual ramp, 50 offered messages/s, 900-second steady window |
| E — Burst | `npm run perf:burst` | 200 offered messages/s for a bounded window, queue growth and subsequent controlled recovery |
| F — History | `npm run perf:history` | Paginate a stable 10,000-message snapshot while new messages arrive; exact ordering/ID checks |
| G — Recipient | `npm run perf:recipient` | Genuine authorised fan-in to one account, conversation isolation and exact unread reconciliation |
| H — Reconnect | `npm run perf:reconnect` | Fresh tickets, cross-instance reconnect, durable recovery and instance restart |
| I — Sessions | `npm run perf:sessions` | Independent sessions/shared-session tabs, private read reconciliation and session revocation |
| J — Idle | `npm run perf:idle` | Idle socket/resource samples, heartbeat/session validation and connection budgets |
| K — Soak | `npm run perf:soak` | Configurable representative traffic; default supports a full 3,600-second run |
| L — Stretch | `npm run perf:stretch` | Explicit 5,000-user configuration with ceilings; never part of automatic CI |
| Two realtime instances | `npm run perf:multi-instance` | Real processes sharing the isolated database; durable messaging/receipt/recovery checks |
| Notification workers | `npm run perf:notifications` | Bounded genuine outboxes, fake providers, concurrent owners and controlled failure/recovery |
| Frontend | `npm run perf:browser` | Installed browser, real authentication, large history, bounded DOM, actual incoming reconciliation and mobile/keyboard checks |
| Database/listener recovery | `npm run perf:resilience` | Terminate only the exact owned listener; optionally opt in to a watchdog-protected pause of the separately owned task database |
| Actual SQL | `npm run perf:plans` | Internal credential-verified production queries, sanitized plans, buffer/row/JIT timings and storage |

The controller refuses an excessive user count unless both a sufficient `--max-users` ceiling and `--high-load` are present. The heavier package aliases make their opt-in and ceilings explicit. A declared 5,000-user command is an implemented scenario, not evidence that 5,000 connections were achieved.

Custom bounded execution uses the same entry point:

```sh
node --import tsx benchmarks/performance/cli.ts run \
  --scenario baseline --profile medium --users 100 --max-users 100 \
  --ramp-seconds 10 --steady-seconds 60 --down-seconds 5 \
  --messages-per-second 10 --prepared-sessions --enforce-targets \
  --seed ts-rt-014 --output runs/controlled-baseline
```

The example uses POSIX line continuations; on PowerShell, put it on one line. Supported settings include `--url`, `--realtime-url`, `--second-realtime-url`, `--users`, `--max-users`, `--high-load`, `--ramp-seconds`, `--steady-seconds`, `--down-seconds`, `--connection-seconds`, `--messages-per-second`, `--profile`, `--seed`, `--run`, `--output`, `--max-in-flight`, `--max-rss-mb` and `--min-free-mb` and `--allow-chaos` (resilience only). Durations, queue/ledger/sample sizes, concurrency and response sizes are bounded. Long runs must respect the exact consistency ledger ceiling as well as memory limits; exceeding a ceiling aborts with partial evidence, not a successful capacity claim.

## Results and thresholds

Each completed or failed scenario saves machine-readable `result.json` and readable `summary.md`. Reports contain the exact command, initial/observed dataset counts, actual build and runtime/source manifests, preparation mode/time, offered/admitted/committed rates, conservative millisecond p50/p95/p99 latency histograms, unexpected failures, separate admission rejections, observed connections, resource samples, consistency checks and teardown diagnostics. User/message/conversation identifiers, content, addresses, tokens and subscription keys do not become metric labels or public reports.

Latency populations and timing origins are explicit. In particular, the message signal observation spans request start to receipt of the real socket signal; it is conservative relative to commit-to-signal latency and is not external email/push delivery. HTTP/body retrieval, socket notification and rendered DOM application are distinct observations. Node deduplication does not prove rendered DOM deduplication; the browser scenario owns that check. A partial or aborted scenario cannot establish a configured duration or unverified correctness assertion.

The engineering objectives remain submission p95<300 ms, conversation/history p95<500 ms, unread p95<200 ms, message signal p95<1,000 ms/p99<2,000 ms, and typing/read propagation p95<1,000 ms, with unexpected request failure rate<0.1%. Target offered traffic remains 50 messages/s sustained and 200/s burst. `--enforce-targets` returns a nonzero exit code when configured targets fail. Correctness failures always fail the run. The small shared-runner CI smoke deliberately does not gate fragile latency targets, and its results do not certify target-load latency.

```sh
npm run perf:report
```

The aggregate report retains failed/partial executions and links each to its source result. Its observed peak concurrency is separate from verified steady concurrency. A 100,000-row user table never becomes a claim about 100,000 simultaneous connections. [Performance results](performance-results.md) records what this implementation exercise actually executed and every unmet/untested target.

## SQL and worker boundaries

`perf:plans` captures SQL from the real Views/repository/recovery/metadata calls, retaining fingerprints, numeric planning/execution/JIT/buffer/row data, fixed relation/index names and storage sizes. Bound parameters, raw conditions and message data are excluded. Read plans use EXPLAIN ANALYZE and BUFFERS inside rolled-back transactions. Optional write samples execute only in rollback-only transactions and their standalone write plans are estimated, not advertised as EXPLAIN ANALYZE write-cost measurements. No query/index/JIT change is justified merely by a small-table sequential scan.

The worker scenario also captures the existing abandoned email/push claim SQL before timed processing: reads use rolled-back ANALYZE plans and writes remain estimated. Sampling time belongs to setup. Post-claim reads may be empty; this does not establish backlog authority cost, expired-lease or final-authority plan coverage. Those boundaries remain explicit in each report.

Worker fixtures use actual consent, encrypted subscriptions, canonical message enqueue, private read positions and current policy checks. Use a freshly seeded fixture for a controlled worker run. Prior messaging workloads can leave intents, consent/read state, accepted batches and frequency reservations that would contaminate the controlled provider and cancellation assertions. Do not delete or reset historical work to manufacture an empty starting state.

The providers retain bounded aggregate/HMAC state, never a large array of email bodies or addresses. Wall-clock processor throughput, deliberate provider timeout, preparation work and virtual scheduling advancement are separate fields. Advancing the explicit programmatic fixture clock avoids waiting 15 minutes for eligibility; no environment setting or public production endpoint enables that clock.

Independent processor owners prove PostgreSQL claim coordination but are labelled separately from multiple OS worker processes. Push physical attempts and email idempotent logical acceptances are distinct. Successful provider submission does not establish external delivery, unread changes, Delivered or Read. The same fake-only boundary applies to every backlog, cancellation, lease/retry and channel-fairness exercise.

## Scaling, CI and staging

Persisted changes reach each realtime process through its own shared PostgreSQL listener. Live typing and presence aggregation remain process-local. The two-instance scenario verifies durable messaging/receipts/recovery; it explicitly does not certify cross-instance ephemeral feature parity. Keep one realtime replica for the current full product, as the [readiness guide](production-readiness.md) explains. A distributed socket adapter alone would not merge the existing local activity maps or change explicit local recipient iteration.

`.github/workflows/verify.yml` defines normal units/lint/type/build checks, isolated database tests and a small correctness smoke. `.github/workflows/performance.yml` defines explicitly dispatched dataset/load/soak exercises; no large workload runs on every pull request. Both use least-privilege repository access, pinned current action commits, dedicated test services and artifact paths that exclude private dataset handles. These workflow definitions were statically reviewed locally; a local test run is not a claim that GitHub Actions ran successfully.

For a later authorised staging exercise, use a dedicated load-controller runner and a synthetic, isolated staging database, with the same owned production-build children and bounded loopback service targets. A reviewed private tunnel can expose only that dedicated performance database to the controller's loopback port. Keep production credentials and real provider delivery absent. Record the actual network/CPU/memory/database limits and include edge/proxy testing as a separate approved exercise. The current controller intentionally does not attach to an arbitrary running Railway URL, and therefore does not certify Railway edge routing, live platform limits or public-provider delivery.

## Cleanup

```sh
npm run perf:cleanup -- --run <owned dataset UUID>
```

Stop owned load/application processes first. Cleanup proves the private nonce/schema and excludes an active run before dropping only that generated schema. The same explicit run identifier supports recovery of a failed seed that has an ownership file but no successful dataset handle. It never drops the database, normal schemas or another run's tables. Private local metadata and public results remain available for diagnosis; do not use recursive filesystem cleanup on a computed unverified path.

When all owned datasets and processes have been verified clear, the operator may remove **only the separately identified disposable container** created for the exercise. Preserve normal containers and cached images. The implementation handover records the task-specific container/volume/port cleanup evidence; those ephemeral resource identifiers are not reusable production configuration.

## Controlled resilience boundary

The listener probe targets only the current database/user and the exact dataset application name. Database pause is separately opt-in with `--allow-chaos` and requires `PERF_TASK_CONTAINER_ID` to identify a disposable, auto-remove, task-labelled container with an exclusive loopback PostgreSQL binding. Controller and recovery child independently validate the local Docker endpoint and exact ownership. Remote Docker contexts are rejected. The helper reserves time for unpause, restores on ordinary parent loss/abort, and records restoration/budget evidence. A hard operating-system kill or Docker daemon failure can defeat a JavaScript watchdog; this is an explicitly controlled local experiment, not a guarantee against host failure. Never enable it for ordinary application databases.
