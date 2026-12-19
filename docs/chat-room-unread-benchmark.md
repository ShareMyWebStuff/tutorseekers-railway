# Group unread benchmark

The final v2 run meets the controlled database targets: summary p95 **160.863ms** for 50 rooms containing 10,000 messages each, and read advancement p95 **29.750ms**. The half-blocked workload reaches **198.859ms** p95, narrowly below 200ms. The earlier v1 performance miss is retained below; its correctness/cleanup `PASS` did not qualify its latency targets.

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
