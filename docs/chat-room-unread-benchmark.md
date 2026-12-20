# Group unread benchmark

The historical TS-CHAT-012 v2 run meets the controlled database targets: summary p95 **160.863ms** for 50 rooms containing 10,000 messages each, and read advancement p95 **29.750ms**. The half-blocked workload reaches **198.859ms** p95, narrowly below 200ms. The earlier v1 performance miss is retained below; its correctness/cleanup `PASS` did not qualify its latency targets. The TS-CHAT-012A controlled comparison appended below records the subsequent corrective run and its observed tail regressions.

## Reproduction and measurement scope

Run `npm run chat:benchmark:unread` with `CHAT_TEST_DATABASE_URL` pointing only at the guarded disposable loopback database named `tutorseekers_chat_test`. The benchmark rejects production/Railway configuration, creates a nonce-owned schema, applies actual migrations and leaves triggers enabled. Normal development `DATABASE_URL` is not used or reset. Choose a new ignored output file for every run:

```text
npm run chat:benchmark:unread -- --output dist/chat-unread-benchmark/new-run.json
```

Existing evidence is not overwritten. The implementation is [benchmarks/chat-room-unread.ts](../benchmarks/chat-room-unread.ts). Retained reports are `dist/ts-chat-012/unread-benchmark-v1.json` and `unread-benchmark-v2.json`; the pre-correction source patch and SQL/helper snapshots are retained alongside them. Large generated reports and plans stay outside tracked source.

The workload calls actual PostgreSQL repositories, existing indexes and read transactions, observes committed notifications through a real PostgreSQL listener, and exercises the production unread summary controller with native Node timers. Expected counts are asserted independently. Repository timings include transaction/authority work, and exclude HTTP middleware, its separate durable rate-budget operation, browser rendering and network transport. Native controller recovery uses a simulated client with the real repository. The separate `npm run chat:test:unread` suite measures actual authenticated browser/transport behavior; its final three executions are recorded in the [handover](ts-chat-012-handover.md).

Both complete runs used the same local hardware, runtime, database configuration and fixture workload, sequentially. Primary, blocked, deep-room, zero-unread and read-advancement distributions contain 100 measured samples after five warm-ups. Other room-grid and participant-cardinality cells use 20 measured samples after five warm-ups; their tails are descriptive, and a 20-sample p99 is effectively the observed maximum. Seeding, migration and cleanup time is excluded from individual latency measurements.

## Environment and workload

| Setting | Recorded value |
| --- | --- |
| Host | Windows, Intel Xeon W-2135 at 3.70GHz, 12 logical CPUs |
| Host memory | 68,376,317,952 bytes, approximately 63.68GiB |
| Node.js | v24.10.0 |
| PostgreSQL | 17.12, Debian 17.12-1.pgdg13+1, x86-64 |
| Database settings | `shared_buffers=128MB`, `work_mem=4MB`, `max_connections=100`, JIT enabled |
| Trigger mode | `session_replication_role=origin`; constraints and normal triggers enabled |
| Final fixture size | 1,006 fictional accounts, 106 rooms, 2,296 memberships, 595,730 messages |

The room grid covers 1/10/25/50/100 joined rooms. All 100 rooms initially contain 100 messages; the first 50 are extended to 1,000 and then 10,000. Consequently the 100-room deeper stages contain 50 deep rooms plus 50 rooms of 100 messages, rather than 100 deep rooms. A separate room grows to 100,105 messages. Six cardinality stages contain 10/50/100/250/500/1,000 participants and time one authorised member's own unread lookup; they do not simulate 1,000 concurrent requests or launch rendering browsers.

Additional stages cover zero/backlog, bilateral blocking of half the authors, 25 concurrent send/read snapshot cycles, sustained messages, 1,000 duplicate reconnect signals, offline recovery and final authoritative delivery. All correctness and cleanup assertions passed in both complete runs.

## Before and after latency

All values are milliseconds. Acceptance is a p95 target, not a maximum-latency guarantee.

| Workload | v1 median | v1 p95 | v2 median | v2 p95 | v2 p99 | v2 maximum | v2 target |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 50 × 10,000 messages; 500,000 unread | 482.672 | **731.707, missed** | 142.717 | **160.863** | 176.228 | 183.526 | Below 200ms: pass |
| Same rooms; half the authors blocked; 250,000 unread | 203.196 | **282.548, missed** | 153.245 | **198.859** | 247.195 | 311.600 | Below 200ms p95: pass, narrow margin |
| Individual read advancement | 23.763 | 30.384 | 23.500 | **29.750** | 32.450 | 33.804 | Below 100ms: pass |
| One 100,105-message room | 39.634 | 46.177 | 37.978 | 42.990 | 44.892 | 50.421 | No separate numeric target |
| Same deep room, zero unread | 12.540 | 15.118 | 11.513 | 15.007 | 16.567 | 16.658 | No separate numeric target |

The v2 room-grid p95 measurements are:

| Primary-room depth | 1 joined | 10 joined | 25 joined | 50 joined | 100 joined |
| --- | ---: | ---: | ---: | ---: | ---: |
| 100 messages | 20.197 | 18.717 | 16.937 | 28.719 | 19.570 |
| 1,000 messages | 16.202 | 19.748 | 28.309 | 34.396 | 35.799 |
| 10,000 messages | 19.149 | 44.795 | 94.479 | 160.863 | 152.806 |

The 100-joined deeper columns use the mixed depths described above. Small-cell variations are individual observations, rather than proof of monotonic capacity scaling. Participant-cardinality lookup p95 values for 10/50/100/250/500/1,000 members were 14.651/19.441/14.568/13.866/18.172/19.572ms respectively.

Every measured summary used **11 SQL statements per repository request**, independent of 1–100 joined rooms. That includes transaction/authority statements; the batched count itself is one statement. There is no network query per room, conversation-body download or message-recipient unread record. Recorded fixture writes include 595,600 seed messages, 25 concurrent messages, 100 sustained messages and five offline messages; cursor stages perform 105 advancements, 25 snapshot writes and one zero-state setup write. Existing allocator/member/audit/notification triggers perform their normal work. These figures do not claim authenticated HTTP count requests perform no rate-limit writes.

## Actual query plans

The v1 primary `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` executed in **581.859ms**. Its indexed message scans visited 10,000 rows in each of 50 rooms, but the correlated bilateral predicate rescanned an empty `user_block` table **500,000 times**. That avoidable cost was corrected without relaxing visibility or counting by sequence subtraction.

The shared [room read SQL helper](../shared/server/room-read-access-sql.ts) now defines one canonical bilateral blocked-identity set. [Unread queries](../src/lib/chat-rooms/unread-sql.ts) materialize the requester and its blocked set once per statement, then reuse the relation for owner and author filtering. Ordinary history uses the same canonical definition. `NOT EXISTS` preserves NULL-candidate behavior, and duplicate bilateral edges cannot multiply messages. No index, migration, cross-request permission cache or extra round trip was introduced.

| Plan observation | v1 | v2 |
| --- | --- | --- |
| Primary main-statement SQL SHA-256 | `7fd82c0b5bf3f714211a827752f32114ffc012dbe24722b7c047c665bd7d32a5` | `25212740e8b126968da47fa4987c9e17aa93a0bdacce5c07e673b12dd1bfccd2` |
| Primary execution | 581.859ms | 201.890ms |
| Primary physical block-table scans | 500,000 | 1 |
| Primary blocked-set hash build | None recorded | 1 |
| Half-blocked execution | 296.038ms | 191.796ms |
| Message index | Existing `chat_room_message_roomId_messageSequence_key` | Same index; 50 × 10,000-row scans |
| Temporary read/write blocks in these plans | 0 / 0 | 0 / 0 |

EXPLAIN instrumentation is separate from the 100 timed samples. The v2 instrumented primary's 201.890ms is retained despite the ordinary-sample p95 of 160.863ms. PostgreSQL may choose different joins for smaller datasets; the guarantee is canonical filtering with one materialized block-table read, rather than a universal join-node shape. A permanent real-database regression in [tests/integration/chat-unread.test.ts](../tests/integration/chat-unread.test.ts) verifies exact counts, NULL/duplicate bilateral behavior and physical block-table scan loops no greater than one.

## Sustained progress and recovery

The v2 native-controller stage committed 100 messages over 2,518.410ms with 50 rooms of 10,000 messages. It observed **92 required updates during input and eight during the separately reported settling period**. Update latency was median 335.265ms, p95 492.878ms, p99 508.489ms and maximum 523.483ms; the final required update arrived after 353.994ms. There were zero incorrect counts and zero lost final updates. These are coverage observations from coalesced authoritative snapshots, not one gratuitous response per message.

The stage used 11 reconciliation requests, maximum one active request, one queued follow-up and one timer, and observed 105 live notifications. A burst of 1,000 reconnect signals coalesced to one request. Five offline messages recovered in 339.625ms after the simulated client became online. The 25 concurrent snapshot cycles recorded zero incorrect counts, median 43.373ms, p95 57.067ms and maximum 62.880ms; their controlled listener observed 50 invalidations. Actual authenticated browser delivery and reconnection targets are separately qualified in the handover.

## Resources, cleanup and limits

The complete v2 run took 374.919 seconds, including fixture construction and cleanup. Sampled maximum Node RSS was 122,249,216 bytes; final heap used was 19,549,696 bytes. Recorded Node CPU was 4,062,000µs user plus 1,172,000µs system, excluding PostgreSQL CPU. Event-loop delay was mean 15.246ms, p95 16.105ms and maximum 29.852ms. These process measurements include the harness/fixture workload, rather than isolating retained production state or proving an indefinite heap plateau.

After cleanup, independent verification found zero owned schemas and zero owned pool connections. Controller diagnostics showed no timer, deadline, request, watched-room interest, dirty follow-up or running owner. Its listener and pools were closed; the shared disposable PostgreSQL container and existing user services remain under the surrounding validation lifecycle.

The account summary projects at most 100 requested room counts while retaining the exact global total; unread navigation uses 12-room pages. The client retains one active request and one coalesced follow-up, and read claims contain at most 100 visible message IDs. The realtime invalidator retains at most 512 pending change keys, resolves connected users in slices of 1,000 and yields between bounded delivery batches. Overload/lookup failure reduces to content-free recovery. These are implementation bounds, not measured production-user capacity.

The half-blocked p95 passes by only about 1.14ms; its p99 and maximum exceed 200ms. Heavier blocking distributions, cold storage, competing database traffic and other hardware need fresh qualification. Large unread backlogs still require scanning eligible unread tails. Cached local pages and synthetic cardinalities do not establish 100,000-account production capacity, cross-replica transport behavior or a service-level objective. No performance result weakens membership, safeguarding, blocking, read snapshots or BIGINT precision.

## TS-CHAT-012A controlled comparison

The corrective full run passes the controlled p95 targets: **178.480ms** for 50 rooms with 10,000 messages each, **172.436ms** with half the authors bilaterally blocked, and **25.852ms** for individual read advancement. The reviewed `3245e0b123c6c479adc61efb73ca01b293d0055e` baseline measured 175.583/176.798/26.599ms respectively. The primary p95 increased by 2.897ms (1.65%); the blocked and read p95 values improved. Correct counts and cleanup passed in both runs. A 100-joined-room cell and isolated latency tails regressed and are retained below.

Evidence is retained in the ignored reports `dist/ts-chat-012a/unread-baseline-3245e0b.json` and `unread-corrected-sql.json`, with source provenance in `benchmark-provenance.json`. The baseline ran from an archived checkout of the reviewed commit. Both complete runs were sequential on the same Windows Xeon W-2135 host, Node v24.10.0, PostgreSQL 17.12 and database settings listed above, with normal triggers enabled. Each produced 1,006 accounts, 106 rooms, 2,296 memberships and 595,730 messages in its own disposable schema.

The provenance compares five files: the full benchmark, unread SQL, unread repository, summary controller and canonical room-read SQL helper. All five are identical after **only CRLF-to-LF normalization**. Their raw byte hashes differ; this is not a claim of byte-for-byte identity. The corrective work refines membership notification targeting and visible-read/divider behavior while preserving the measured count SQL and existing benchmark logic. Additive migration029 updates membership notification routing; it adds no count table, count index or per-message recipient record. Differences in this single run pair cannot establish a causal SQL optimization or regression from the corrective implementation.

The 50-room summary cells at each depth, blocked/deep/zero-unread scenarios and read advancement each use **100 measured samples after five warm-ups**. Other room-grid and participant-cardinality cells use **20 samples after five warm-ups**. The concurrent stage contains 25 cycles; native input/recovery stages have their own event counts. These sample sizes are preserved, rather than describing every cell as a 100-sample distribution. All values below are milliseconds; a 20-sample p99 is the observed maximum.

### Complete repository distributions

| Summary workload | Joined rooms | Samples | Baseline median | Corrected median | Baseline p95 | Corrected p95 | p95 change | Corrected p99 | Corrected maximum |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 messages per room | 1 | 20 | 12.794 | 12.261 | 15.309 | 13.889 | -9.28% | 13.960 | 13.960 |
| 100 messages per room | 10 | 20 | 13.152 | 12.520 | 14.883 | 15.281 | +2.67% | 16.751 | 16.751 |
| 100 messages per room | 25 | 20 | 14.035 | 12.602 | 16.628 | 13.915 | -16.32% | 13.956 | 13.956 |
| 100 messages per room | 50 | 100 | 15.161 | 14.521 | 20.064 | 19.003 | -5.28% | 19.803 | 22.286 |
| 100 messages per room | 100 | 20 | 18.406 | 16.984 | 24.924 | 27.447 | +10.12% | 29.335 | 29.335 |
| 1,000 messages in primary rooms | 1 | 20 | 12.331 | 12.347 | 17.646 | 13.782 | -21.90% | 15.405 | 15.405 |
| 1,000 messages in primary rooms | 10 | 20 | 15.546 | 16.304 | 17.837 | 17.471 | -2.05% | 17.570 | 17.570 |
| 1,000 messages in primary rooms | 25 | 20 | 20.255 | 20.538 | 21.021 | 24.354 | +15.86% | 30.600 | 30.600 |
| 1,000 messages in primary rooms | 50 | 100 | 26.833 | 27.561 | 32.757 | 32.602 | -0.47% | 36.026 | 58.351 |
| 1,000 messages in primary rooms | 100 | 20 | 29.586 | 36.230 | 35.939 | **55.594** | **+54.69%** | **250.485** | **250.485** |
| 10,000 messages in primary rooms | 1 | 20 | 15.089 | 16.240 | 16.425 | 21.509 | +30.95% | 22.250 | 22.250 |
| 10,000 messages in primary rooms | 10 | 20 | 40.068 | 40.061 | 43.651 | 45.259 | +3.68% | 48.161 | 48.161 |
| 10,000 messages in primary rooms | 25 | 20 | 77.220 | 86.959 | 92.011 | 96.289 | +4.65% | 96.647 | 96.647 |
| 10,000 messages in primary rooms | 50 | 100 | 142.435 | 142.955 | 175.583 | **178.480** | +1.65% | 189.528 | **205.073** |
| 50 deep rooms plus 50 small rooms | 100 | 20 | 142.910 | 142.472 | 158.007 | 157.979 | -0.02% | 174.312 | 174.312 |
| Half the authors bilaterally blocked | 50 | 100 | 149.193 | 148.389 | 176.798 | **172.436** | -2.47% | 187.957 | **215.365** |
| One 100,105-message room | 1 | 100 | 38.514 | 38.349 | 44.144 | 42.896 | -2.83% | 47.109 | 47.564 |
| Same deep room, zero unread | 1 | 100 | 11.800 | 11.069 | 14.600 | 14.577 | -0.15% | 16.927 | 18.158 |

At 100 joined rooms, the 1,000-message stage contains 50 rooms of 1,000 messages and 50 rooms of 100 messages; the 10,000-message stage likewise contains only 50 deep rooms. The full cardinality comparison for an individual member's unread lookup follows. Each cell has 20 measured samples after five warm-ups.

| Room participants | Baseline median | Corrected median | Baseline p95 | Corrected p95 | p95 change | Corrected p99 / maximum |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 14.597 | 12.927 | 18.226 | 17.399 | -4.53% | 17.475 |
| 50 | 13.575 | 12.547 | 15.022 | 15.048 | +0.18% | 15.317 |
| 100 | 13.663 | 12.521 | 14.505 | 16.455 | +13.45% | 16.545 |
| 250 | 13.189 | 12.584 | 16.833 | 13.164 | -21.80% | 13.874 |
| 500 | 13.872 | 12.591 | 19.528 | 14.624 | -25.11% | 18.574 |
| 1,000 | 13.155 | 12.382 | 14.669 | 13.296 | -9.36% | 16.937 |

| Additional workload | Samples | Baseline median / p95 | Corrected median / p95 | p95 change | Corrected p99 / maximum |
| --- | ---: | ---: | ---: | ---: | ---: |
| Individual read advancement | 100 | 21.810 / 26.599 | 21.091 / **25.852** | -2.81% | 29.533 / 30.088 |
| Concurrent send/read snapshot cycles | 25 | 40.005 / 49.435 | 38.251 / 56.482 | +14.25% | 60.697 / 60.697 |

There are **no misses of the specified p95 targets** in this run pair. That does not establish a maximum latency below 200ms. The primary and blocked corrected maxima are 205.073ms and 215.365ms. The 100-joined/1,000-primary cell's p95 rose 19.656ms (54.7%) and its maximum rose from 41.325ms to 250.485ms; its median also rose from 29.586ms to 36.230ms. Its query capture recorded a maximum individual statement round trip of 144.367ms, versus 28.206ms before. This is an observed distribution/tail regression requiring qualification; the capture lacks per-sample server CPU, wait and host scheduling attribution, so its cause remains unresolved. The concurrent-cycle p95 rose 7.047ms (14.3%), while its median and maximum fell. Every cell's relative p95 change, including smaller increases at 1/10/25/100 joined-room cells and at 50/100 participants, remains explicit in the complete tables.

Each measured summary still uses 11 SQL statements per repository request, including transaction/authority work: captures contain 275 statements for 20 samples plus five warm-ups, and 1,155 for 100 samples plus five warm-ups. The main count-statement SQL hash remains `25212740e8b126968da47fa4987c9e17aa93a0bdacce5c07e673b12dd1bfccd2`. Migration029's membership-DML trigger is not executed by these read-only summary requests. Separate instrumented primary plans took 203.560ms before and 208.630ms after; half-blocked plans took 192.984ms and 189.153ms. These EXPLAIN timings are retained separately from the 100-sample p95 target results.

### Existing native input, recovery and resource comparison

The unchanged benchmark's native stage commits 100 messages at a configured 25ms cadence against the 50-room/10,000-message fixture. Required deliveries represent coverage by useful coalesced authoritative snapshots.

| Native stage measurement | Reviewed baseline | Corrected run |
| --- | ---: | ---: |
| Continuous input duration | 2,521.692ms | 2,521.926ms |
| Required deliveries during input / after input | 83 / 17 | 92 / 8 |
| Delivery median / p95 / p99 / maximum | 343.897 / 507.619 / 545.998 / 557.388ms | 332.148 / 491.062 / 506.325 / 511.475ms |
| Final required update delay | 419.781ms | 342.293ms |
| Reconciliation requests / observed snapshots | 11 / 11 | 11 / 11 |
| Maximum active request / pending follow-up / timer | 1 / 1 / 1 | 1 / 1 / 1 |
| Live notifications | 105 | 105 |
| Reconnect burst signals / resulting requests | 1,000 / 1 | 1,000 / 1 |
| Five offline messages: recovery delay | 367.795ms | 363.503ms |
| Incorrect counts / lost final updates | 0 / 0 | 0 / 0 |

| Whole-process measurement | Reviewed baseline | Corrected run |
| --- | ---: | ---: |
| Elapsed, including fixture setup and cleanup | 372.116s | 378.655s |
| Sampled maximum Node RSS | 133,804,032 bytes | 135,368,704 bytes |
| Final Node heap used | 16,247,360 bytes | 18,100,744 bytes |
| Node CPU user / system | 3,891,000 / 797,000 microseconds | 3,688,000 / 953,000 microseconds |
| Event-loop delay mean / p95 / maximum | 15.246 / 16.105 / 42.893ms | 15.260 / 16.114 / **53.150ms** |
| Owned schemas / named pool connections after cleanup | 0 / 0 | 0 / 0 |

The 53.150ms event-loop outlier exceeds 50ms and is explicitly retained. Its p95 remains close to the baseline, but the aggregate monitor supplies no timestamp or cause attribution; GC, host scheduling and PostgreSQL/client waits cannot be distinguished from this report. This process-wide monitor peak and the 250.485ms repository-request tail measure different paths; neither is a measured synchronous scheduler batch. No synchronous-scheduler latency guarantee or retained-memory improvement is inferred from these whole-process numbers. Node CPU excludes PostgreSQL CPU. Both listeners and pools closed, and both summary controllers retained zero timers, deadlines, requests, interests, dirty follow-ups and running owners after cleanup.

### Separate sustained membership workload

The new [native reconciliation benchmark](../benchmarks/chat-room-unread-reconciliation.ts) measures CHAT-R22 using the actual PostgreSQL membership trigger, strict event parser, realtime targeting, global/room controllers and visible occupancy authority. It is a separate workload from the unchanged SQL benchmark above:

```text
node --import tsx benchmarks/chat-room-unread-reconciliation.ts --output dist/ts-chat-012a/new-reconciliation-run.json
```

In `dist/ts-chat-012a/reconciliation-native-final.json`, continuous input ran for **30,012.568ms**, with 300 committed other-member changes and 300 eligible messages across three rooms and two independently authenticated sessions. The configured cadence was 100ms, and authoritative responses were delayed 150ms. Both tabs progressed: **zero starved eligible tabs**, 594/600 required deliveries during input and 600/600 after a separately measured 185.471ms settling phase. First fresh updates arrived after 459.522/459.706ms; delivery median/p95/p99/maximum were **365.605/535.352/561.603/831.030ms**, within the 1,000ms controlled bound. The active room made 196 successful updates during input. There were zero unchanged-viewer access frames and zero unread hints caused by another member's changes.

Three actual occupancy authority queries completed and both visible viewers renewed at the fixed boundary during input. Genuine own-membership withdrawal concealed old admission state during continued activity; the renewed membership generation, listener recovery and a final in-flight invalidation reconciled correctly. Maximum controller concurrency and pending follow-up were one. Final diagnostics recorded zero retained request, timer, interest, queue, activity, grace and room/index resources; the owned schema and pools were cleaned. Seven supplementary typing publication passes completed and none were abandoned. Event-loop p95/maximum were 21.086/25.772ms, with final Node RSS 125,157,376 bytes.

A subsequent metrics-only change records actual membership commit interval minimum/median/p95/maximum and accepted changes per second, using monotonic timestamps immediately after each PostgreSQL autocommit UPDATE. The permanent [integration regression](../tests/integration/chat-unread-reconciliation.test.ts), run by `npm run chat:test:db`, collects that final cadence evidence. See the [corrective handover](ts-chat-012a-handover.md) for its full validation result and the separate authenticated browser executions. The configured 100ms cadence in the earlier isolated artifact is not presented as an independently measured distribution of commit intervals.

## TS-CHAT-013 regression observation

The unchanged unread benchmark was rerun separately after the group-notification implementation, using the same local Xeon W-2135 / Node 24.10 / PostgreSQL 17.12 environment documented in the [TS-CHAT-013 handover](ts-chat-013-handover.md). This single later run is a regression observation rather than a controlled before/after improvement comparison. It completed in 390.523s, with normal triggers, zero incorrect counts or lost final updates, and independently verified schema/pool cleanup. The full ignored report is `dist/ts-chat-013/final-unread-benchmark/report.json`; the independent audit recomputes targets from actual samples instead of relying on exit status.

| Current measurement | Result |
| --- | ---: |
| 50 rooms x 10,000 messages, summary p95 / p99 / maximum | 169.108 / 187.334 / 194.745ms |
| Half-blocked summary p95 / p99 / maximum | 194.719 / 232.191 / 332.028ms |
| Individual read advancement p95 / maximum | 31.251 / 101.070ms |
| 100,105-message room summary p95 / maximum | 49.051 / 94.557ms |
| Zero-unread indexed-tail summary p95 / maximum | 15.867 / 16.929ms |
| SQL statements per summary request, all 18 cells | 11 |

Both primary p95 targets pass; they are not maximum-latency guarantees. Six participant cohorts (10/50/100/250/500/1000), exact 1006 accounts / 106 rooms / 2296 memberships / 595730 messages, 105 monotone read operations, 25 concurrent snapshot cycles and captured bilateral-block scans with at most one execution each pass.

The separate short native reconciliation workload covered 82 of 100 required updates during input and 18 afterward. Delivery p95/maximum was 521.838/541.045ms; the final update took 469.755ms. One thousand reconnect signals caused one request, and five offline messages recovered in 356.500ms. Maximum active request / pending follow-up / timer remained 1/1/1. All controller resources were zero/false after shutdown; independent schema and named-pool connection checks were zero. Sampled RSS was 128.863 MiB and whole-process event-loop p95/maximum was 16.105/25.690ms. Simulated-controller timings do not establish browser or production network capacity.
