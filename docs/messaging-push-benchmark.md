# Browser notification benchmark

All nine workload records are collected: two preserved measurements from the initial invocation and seven from a successful continuation. The initial command failed at a setup prerequisite for workload 3; it is not relabelled as a successful full run. The separate 10,000-row plan/storage invocation also passed without replaying provider deliveries.

The [production processor and outbox harness](../benchmarks/messaging-push.ts) measures local PostgreSQL work and real `web-push` encryption/VAPID against a controlled receiver. It makes no external provider request, establishes no OS delivery guarantee and is not a production capacity test. See the [operational guide](browser-push-notifications.md) for eligibility, configuration, grants, retention and platform limits. The [main handover](ts-rt-012-handover.md) records the complete validation and deployment status separately.

## Method and scope

The guarded harness creates its own random schema in the explicit TS-RT-012 disposable PostgreSQL/PostGIS database. It never falls back to ordinary `DATABASE_URL`, resets an application database or uses a real customer subscription. Each dataset uses genuine trusted member/session fixtures, explicit account opt-in, encrypted native-shaped registrations and the normal conversation/message repository. Constraints, policy checks, triggers and transaction boundaries remain enabled.

Creation and processing are timed separately. Creation includes every ordinary conversation/initial-message transaction, participant creation, private metadata work, durable recovery and push enqueue. Its statement counter measures application-issued PostgreSQL driver queries; SQL executed internally by triggers/functions is not counted as another driver call. Registration and account-fixture setup are outside the creation interval. Processing includes claims, two current-authority checks per dispatch, actual maintained-library encryption/VAPID, local controlled responses and lease completion. It also includes the harness's drain-statistics queries; it is not an isolated SQL execution time.

The initial delay, consolidation cap, accepted-notification interval, request deadline, lease duration and retry bounds remain the production defaults. Controlled clock advancement moves work to stored due times without shortening policy values. Session fixtures remain valid through the controlled clock horizon. Controlled sender holds expose admitted concurrency, then release the same encrypted requests. Receiver keys and payloads never enter the result artifacts; only aggregate counters and byte counts are retained.

One consumer is one actual processor instance with default concurrency 4 and batch size 20. Four consumers in this harness share a local process and a fixture pool capped at 12 connections; their aggregate physical request maximum is 16. This is not a claim that one default production processor admits 16 requests, or that four distributed Socket.IO replicas are ready for deployment. Production push has its own two-connection database pool; the harness pool and controlled zero-network receiver are deliberately stated measurement conditions.

Heap deltas use `heapUsed` after an explicit GC when available. They exclude dataset setup, are not peak heap/RSS measurements and can vary with runtime collection and JIT behaviour. Local jobs/second includes database, JavaScript, encryption and harness overhead. It is not vendor throughput, internet latency or expected user notification latency.

## Completed measurements

Both datasets used **one distinct recipient account**. Devices were separate registered synthetic receivers for that account. Each dataset created 1,000 conversations and their initial incoming messages; increasing from one to ten registrations produced 1,000 versus 10,000 job mailboxes. Neither dataset represents 1,000 or 10,000 concurrently active members.

| Workload | Conversations / incoming messages | Recipient accounts | Devices | Consumers | Jobs |
| --- | ---: | ---: | ---: | ---: | ---: |
| `1000-pending-jobs-one-consumer` | 1,000 | 1 | 1 | 1 | 1,000 |
| `10000-pending-jobs-four-consumers` | 1,000 | 1 | 10 | 4 | 10,000 |

| Workload | Creation time, ms | Creation driver statements | Processing time, ms | Processing driver statements | Observed jobs/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,000 jobs, one consumer | 68,029.341 | 26,000 | 23,207.530 | 3,305 | 43.089 |
| 10,000 jobs, four consumers | 71,788.572 | 26,000 | 145,350.778 | 32,725 | 68.799 |

| Workload | Accepted / requests | Encryption verified | VAPID verified | Maximum physical requests | Post-GC heap delta, bytes | Additional drain rounds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 jobs | 1,000 / 1,000 | 1,000 | 1,000 | 4 | 1,205,216 | 49 |
| 10,000 jobs | 10,000 / 10,000 | 10,000 | 10,000 | 16 | 779,432 | 124 |

The drain-round field excludes the initial concurrently launched processor round. Both datasets ended with zero active controlled requests, no aborted request, no network error and only controlled HTTP 201 responses. Encrypted bodies totalled 268,000 and 2,680,000 bytes respectively: 268 bytes per request in these single-message payloads. There were zero external network requests and no retained plaintext payload samples.

The initial partial artifacts do not record a complete command wall time. The continuation records Node.js v24.10.0, `win32` and 12 logical CPUs. The configured database image was `postgis/postgis:17-3.7`; neither the CPU model nor PostgreSQL minor release is recorded in the benchmark result. Per-workload times above are not command duration, and the image tag alone does not prove a minor release.

## Failed invocation and continuation provenance

The initial command failed with `AssertionError` while setting up `multiple-subscriptions-per-recipient` (25 conversations × 3 devices, two consumers). Its clock helper advanced to the earliest stored due time, making only the earliest device cohort ready. The setup then required eight held requests, although those requests could not all be admitted in that first wave. The two large datasets had enough already-due work and completed their exact acceptance/encryption/VAPID/concurrency assertions before this prerequisite failed.

This was a benchmark setup failure, not a successful full run or proof of a worker/provider failure. The corrected setup advances to the maximum stored ready deadline for a deliberately fully ready backlog, preserving the policy values. The general drain loop still advances to actual stored retry/lease deadlines. No shorter production delay or additional worker admission is introduced.

The first two completed records and the original source are retained in:

- `dist/ts-rt-012/benchmark-diagnostic-initial/failure.json`
- `dist/ts-rt-012/benchmark-diagnostic-initial/progress.json`
- `dist/ts-rt-012/benchmark-diagnostic-initial/messaging-push.original.ts`
- `dist/ts-rt-012/benchmark-first-two-manifest.json`

The manifest pins the failure artifact and original source by SHA-256. Continuation validates those pins, requires exactly the two completed records with exact acceptance/encryption/VAPID/concurrency totals and preserves their JSON unchanged. Workloads 3–9 ran in a new owned schema; they did not rerun or replace the 10,000-provider-request evidence. A third, separate 10,000-row reseed supplied plan/storage evidence only, with zero provider requests.

PowerShell stderr termination prevented recording a complete wall time for the first failed invocation. No duration is inferred by summing its partial workload intervals. The successful continuation command took **95,329.277 ms**; its JSON combines the unchanged first two records with seven newly measured workloads. The successful plan/storage command took **68,430.557 ms**, including **67,247.385 ms** of genuine conversation/message creation. These are separate invocations, not one end-to-end nine-workload command time.

| Provenance | SHA-256 |
| --- | --- |
| Preserved initial failure artifact | `7affa823e08ca0b11e2a19a567f1abd9d33200cf21021d91042d3dc5f509ad3e` |
| Preserved original benchmark source | `9ea5d8bb63d2e3533b0f3fa80c9475022fb4062a64f087a33e0e96d6d24fa41f` |
| Completed continuation and plan harness | `f173d213428e4901acef407800d828e7955d88cb0496bb777ddad5e4f3a18b01` |

## Seven continuation measurements

| Workload | Actual scope and result | Measured time, ms | Driver statements |
| --- | --- | ---: | ---: |
| Multiple subscriptions | One recipient, 25 conversations, three devices, two consumers; 75/75 accepted, maximum 8 active | 1,014.470 processing | 258 processing |
| Rapid message burst | 100 replies plus initial message; three jobs, three acceptances, fixed original deadline | 4,086.193 | 2,518 |
| Invalid subscription backlog | 100 recipients with ten devices each: 1,000 distinct invalid subscriptions and jobs; 500 HTTP 404 + 500 HTTP 410; zero active devices afterward | 22,178.635 | 3,306 |
| Provider throttling/outage | 100 jobs; 100 HTTP 429, 100 HTTP 503, 100 HTTP 201; exact 300 attempts and 2-second Retry-After | 8,368.005 | 997 |
| Interrupted worker | 100 jobs; four physical requests aborted; all 100 later accepted and obsolete completion rejected | 2,619.684 recovery | Not separately recorded |
| Message-transaction overhead | 30 disabled then 30 enabled samples; no external call inside either transaction | See table below | Not separately recorded |
| Retention cleanup | 100 old completed jobs and one revoked device removed; genuine application record counts unchanged | 16.555 | 4 |

The small multiple-subscription dataset required the setup correction: initially only three jobs were due; the deliberate fully ready wave had all 75 due before admission. Its separate creation interval was 1,545.336 ms and 650 driver statements, with 829,888 bytes post-GC heap delta and one additional drain round. These values are distinct from its processing interval.

The invalid-subscription workload contacts 1,000 distinct invalid devices once each. It does not claim that 1,000 jobs for only ten endpoints required 1,000 contacts, and it does not measure 1,000 successful recipients. The interrupted-worker record contains 104 real encrypted/VAPID-verified controlled requests: four aborted requests plus 100 accepted recoveries.

| Message transaction | Samples | Median, ms | p95, ms |
| --- | ---: | ---: | ---: |
| Push enqueue disabled | 30 | 22.598 | 25.517 |
| Push enqueue enabled, three mailboxes | 30 | 40.778 | 46.814 |

The median difference was 18.180 ms on this fixture. Samples were sequential and unpaired, with disabled samples first; cache, planning, JIT and time-order effects are not controlled. This is not a universal per-message surcharge or a production latency promise.

## Query timing and plan evidence

The grouped driver timings below cover only the continuation's workloads 3–9, including their setup and drain-statistics queries. They do not describe the cleaned original 10,000-job dataset. Overlapping queries can make summed statement time exceed command wall time.

| Query category | Count | Mean, ms | Maximum, ms |
| --- | ---: | ---: | ---: |
| Enqueue | 557 | 17.532 | 36.420 |
| Claim | 402 | 3.597 | 6.360 |
| Current authorisation | 3,164 | 40.410 | 133.589 |
| Finish | 1,579 | 4.509 | 121.289 |
| Other, including ordinary business/setup/control queries | 33,249 | 1.250 | 54.351 |

`results.json` also contains estimated `EXPLAIN (FORMAT JSON)` plans from the continuation schema. Those are non-executing estimates. The separate `large-plans-and-storage.json` uses actual `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)` on a newly seeded dataset of **1,000 genuine conversations/messages, ten subscriptions and 10,000 job rows**. Preparatory normal claim/authorisation establishes a valid lease; the analysed statements execute inside an explicit transaction that is rolled back. No provider request or delivery replay occurs, and this is not counted as a tenth workload.

| Exact production query, separate large fixture | Planning, ms | Execution, ms | Observed plan shape |
| --- | ---: | ---: | --- |
| Claim four eligible jobs | 0.287 | 5.271 | Sequential scan of 9,996 remaining eligible rows, sort/limit/row locks, then primary-key updates |
| Authorise one leased job | 29.803 | 0.972 | Lease index, conversation/participant/account/profile/identity indexes and indexed message-sequence checks; a small subscription-table scan |

The near-all-ready 10,000-row claim chose a **sequential scan and sort**. It is not described as a universal index scan or constant-time claim. Production has available/lease/expiry indexes, but the planner's choice depends on queue size, due fraction, statistics and heap state. Inspect fresh plans for larger backlogs and mixed due/retry distributions before tuning or claiming capacity.

The authorised direct-conversation plan used `push_job_lease_idx`, `conversation_pkey`, `conversation_participant_pkey`, identity/account/profile keys and `message_conversation_sequence_key`. Its ten-row subscription table used a small sequential scan; unexecuted supervised branches have zero loops. Message checks select only conversation/sequence/sender/time metadata with bounded existence/count probes, never message bodies. A separate real restricted-role regression proves body/subject/email/session-token/presence/read-preference reads and ordinary messaging writes are denied; an execution plan alone is not that privilege proof.

Only safe node/relation/index/row-count/buffer summaries and timing fields are retained. Raw SQL filters, bind values, identifiers, endpoints, credentials and message content are excluded.

## Physical storage snapshots

| Dataset | Job rows | Subscription rows | Job relation bytes | Subscription relation bytes |
| --- | ---: | ---: | ---: | ---: |
| Continuation after workloads 3–9 | 1,281 | 1,011 | 1,400,832 | 1,392,640 |
| Independent representative large reseed | 10,000 | 10 | 4,857,856 | 114,688 |

These are `pg_total_relation_size` snapshots, including each relation's physical allocation/indexes and any applicable TOAST storage. They are not a per-notification bill or a measured lifetime storage-growth slope. Small tables have page/index allocation overhead; updates, deleted rows, vacuum/reuse, retained generations, WAL and backups make linear extrapolation inappropriate. One mailbox can be reused for many notifications. The continuation snapshot must not be attributed to the cleaned initial 10,000-request processing dataset.

## Traffic arithmetic, separate from capacity

The first two workloads measured 268 encrypted body bytes for each generic single-message notification. The final continuation's aggregate average is approximately **267.998 bytes**, with a slight difference from plural wording. Under an **assumption** of five notifications per active registered device per day, the rounded body-only figures in the final artifact are:

| Active devices | Notifications/day | Encrypted body bytes/day | Encrypted body bytes/30 days |
| --- | ---: | ---: | ---: |
| 1,000 | 5,000 | 1,339,991 | 40,199,730 |
| 10,000 | 50,000 | 13,399,906 | 401,997,180 |
| 100,000 | 500,000 | 133,999,052 | 4,019,971,560 |

The monthly column is 30 times the rounded daily artifact figure. These volumes are not the number of registered users or predictions of daily activity. They exclude HTTP headers, VAPID headers, DNS, TCP/TLS, retries, provider responses and other application traffic.

A separate **unmeasured whole-request allowance of 4 KiB per attempt**, including the encrypted body and protocol overhead, matches the handover's illustrative model:

| Active devices assumed | Attempts/30 days at five/day | Illustrative whole-request outbound bytes/day | Illustrative outbound GB/30 days |
| --- | ---: | ---: | ---: |
| 1,000 | 150,000 | 20,480,000 | 0.6144 |
| 10,000 | 1,500,000 | 204,800,000 | 6.144 |
| 100,000 | 15,000,000 | 2,048,000,000 | 61.44 |

GB uses decimal bytes. The 4 KiB allowance is not a packet capture or a measured provider cost; retries multiply attempts and multiple devices multiply work. Actual TLS handshakes, connection reuse, provider headers and responses can differ substantially. This arithmetic scenario is separate from the measured encrypted-body table.

No cloud pricing or monthly CPU/RAM requirement is inferred here. Queue processing rate on a local controlled receiver cannot establish production vCPU, memory, egress cost, OS delivery probability or application replica capacity. The handover keeps any separately sourced resource-price model distinct from these measurements.

## Reproduce and interpret

Use the locked dependencies and only the explicitly approved disposable test environment described by the [notification guide](browser-push-notifications.md). `npm run messaging:benchmark:push` runs the guarded complete harness; the task-specific loopback/database guard must match its allocated isolated fixture. Never substitute a normal application connection string or real provider credentials. The one-off `--continue-first-two` mode accepts only the pinned task manifest described above.

The representative plan/storage command uses `--plan-only` and still creates real constrained data before actual analysed statements. It never contacts a provider. The two successful command records are `dist/ts-rt-012/push-benchmark.command.json` and `push-benchmark-plans.command.json`, both exit 0/signal null. Their corresponding reports are `dist/messaging-push-benchmark/results.json` and `large-plans-and-storage.json`.

Benchmark load was kept separate from browser latency observations. Cleanup reports `after-push-benchmark-first-cleanup.json`, `after-push-benchmark-continuation-cleanup.json` and `after-push-benchmark-plans-cleanup.json` under `dist/ts-rt-012/` record zero fixture schemas, other connections, public application tables and temporary roles in both task databases, free application ports and zero native profiles. The harness stops owned processors, releases controlled sender holds, closes its pools and drops only its random schema. These benchmark cleanup records do not claim the task Docker container was removed or the final browser matrix passed.
