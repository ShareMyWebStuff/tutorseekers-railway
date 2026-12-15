# Durable messaging recovery benchmark

This opt-in benchmark uses the actual PostgreSQL journal functions, recovery repository and HTTP handler factory. Results are local synthetic observations, not production capacity or latency guarantees. The complete TS-RT-008 acceptance/deployment report is [the recovery handover](ts-rt-008-handover.md).

## Reproduce safely

Use Node.js 24, the locked dependencies and a separate local PostgreSQL 17/PostGIS database named `tutorseekers_messaging_test`. Follow [the guarded database setup](messaging.md#local-verification-and-deployment), then set `MESSAGING_TEST_DATABASE_URL` privately and run:

```sh
npm run messaging:benchmark:recovery
```

The runner never falls back to `DATABASE_URL`, refuses non-loopback/production/Railway execution and uses its own random schema. It leaves normal databases and environment files unchanged. Every constraint and trigger remains enabled. Fixture pool/schema/admin cleanup is attempted independently, preserving an original failure alongside cleanup errors. Run it without browser suites or other database benchmarks competing for the machine.

Only aggregate counts, times and query-plan node/index names are written to ignored `dist/messaging-recovery-benchmark/results.json`. Bound identifiers, SQL conditions, cursor tokens, credentials, message bodies and draft text are omitted. A failed run reports only its stage and safe error category/code.

## Method

1. Apply existing migrations through 011, then create 1,000 fictional members, 10,000 valid conversations and 100,000 messages. Exactly 1,000 conversations belong to one member. Progress logs contain counts and elapsed time only.
2. Measure three 10-message batches through the actual authorized repository under 011, reporting milliseconds per message. Sessions, permission locks, real transactions and notifications remain active.
3. Apply additive 012 to this populated fixture and measure its duration. There is no journal backfill. Prime 1,000 synthetic recovery heads through the real appender solely to obtain representative metadata-table plans, then measure the same write batches under 012.
4. Capture a safe recovery boundary and commit 1,000 real missed messages. Recover ten 100-row metadata pages through actual in-process `Request`/`Response` handlers, commit an extra message during the fixed-upper cycle and prove the next cycle retrieves it.
5. Measure three handler/factory samples and eight simultaneous server requests. The latter is a supplied server workload, not the browser client's concurrency bound. Every handler request uses actual PostgreSQL session/rate checks with a trusted fixture actor resolver; these measurements exclude browser/network/Better Auth HTTP-login latency.
6. Explain the actual captured production head/page/current-authorization/policy-deadline SQL. A different related tutor has a real future ban, so the deadline query exercises actual affected memberships without denying the selected benchmark conversation. Explain the exact installed cleanup selector obtained from the function definition, rather than a separately maintained approximation.
7. Walk all 1,001 later messages through the existing chronological HTTP handler in bounded 50-message pages. A streaming benchmark consumer retains at most 300 bodies; this is an endpoint/reachability exercise, not a measurement of React rendering or its automatic window-reset strategy. Fetching alone must not advance the persisted read cursor.
8. Measure metadata row/allocated relation sizes, expire only fixture journal timestamps and invoke bounded production cleanup until empty. Verify old positions require full reconciliation and actual messages remain intact.

Planning/execution times are PostgreSQL `EXPLAIN ANALYZE` observations. Handler/factory timings also include driver, transaction and serialization work as applicable. SQL command counts include transaction/control statements. Journal timestamps choose retention candidates only; per-user row-locked bigint versions provide recovery order.

## Measured results

The first complete controlled execution passed. Other browser/benchmark workloads were held during setup and measurement. The existing root database, previous migrations and production limits were untouched.

| Observation | Actual result |
| --- | --- |
| Environment and versions | Windows 10.0.19045, Node v24.10.0, Intel Xeon W-2135 @ 3.70 GHz; PostgreSQL 17.12 / PostGIS 3.7.0. Task-owned disposable container `tutorseekers-rt008-867198`, loopback 64647. |
| Dataset and seed duration | 1,000 members, 10,000 conversations, 100,000 messages; exactly 1,000 conversations for one member. Legacy 011 seed: 248.382 s. |
| Populated 011→012 migration | 12.776 ms; no historical journal backfill. |
| 011 authorized write samples | 19.893 / 20.578 / 19.722 ms per message; median 19.893 ms. |
| 012 authorized write samples | 19.650 / 20.523 / 19.154 ms per message; median 19.650 ms. |
| In-process HTTP handler samples | 35.701 / 29.323 / 27.253 ms, including 21 SQL commands each. This includes actual authentication/rate transactions and JSON, but excludes network and actual login latency. |
| Repository factory samples | 21.268 / 18.958 / 26.177 ms. |
| Fixed-upper backlog | 1,000 real messages committed in 21.204 s. Ten 100-row recovery pages completed in 336.844 ms; an additional message committed during that cycle was retrieved by the next call. A further call confirmed no remaining changes. |
| Eight simultaneous server requests | All eight completed in 102.093 ms; supplied maximum in-process concurrency eight. This is not the browser's concurrency setting. |
| Selected-history reachability | 1,001 later messages retrieved exactly once in 21 bounded HTTP handler pages, 724.054 ms; streaming consumer retained 300 bodies. Persisted unread state was unchanged. |
| Metadata growth | 1,000 heads: 344,064 allocated bytes. 3,084 journal rows: 983,040 allocated bytes; average heap tuple 106.697 bytes. Total metadata relations: 1.266 MiB. |
| Bounded cleanup | 3,084 rows removed by 53 calls in 669.335 ms; maximum deletion batch 1,000. The 20-head limit also bounds sparse-user work. Expired cursor required full reconciliation. All 101,061 actual messages remained. |
| Total and fixture cleanup | 273.324 s before final fixture disposal. Independent verification afterward: zero fixture schemas, other database connections and app listeners. |

Three small write batches do not isolate causal journal overhead. The sampled totals show no slowdown, but the small median difference is within local driver/cache/runtime variation. It is neither a speedup claim nor evidence that additional transactional metadata writes cost nothing.

The complete workflow invokes 25 sync and 21 history handlers across its separate sampling, pagination, concurrency and expiry workloads. These are direct in-process invocations, not physical network requests or an automatic browser's required recovery cost. The actual recovery cycle itself uses ten metadata pages, followed by the next-cycle change and idle checks. Real browser request/concurrency measurements are recorded separately in the handover.

| Actual production query | Planning | Execution | Executed access path |
| --- | ---: | ---: | --- |
| Recipient head / database clock | 0.093 ms | 0.057 ms | `messaging_sync_state_pkey` |
| Ordered recipient journal page | 0.084 ms | 0.075 ms | `messaging_sync_change_pkey` |
| Current authorized identifiers | 6.344 ms | 0.648 ms | Indexed conversation/membership/identity/profile/user/block/guardian lookups; no executed sequential scan |
| Next policy deadline, 1,000 memberships | 0.671 ms | 0.440 ms | Identity and participant indexes; planner scanned the small 1,000-row user table |
| Installed bounded retention selector | 0.218 ms | 0.813 ms | `messaging_sync_change_retention_idx`, `messaging_sync_state_pkey` |

None of these recovery metadata queries reads the message table or message bodies/subjects. The selected-history exercise is separate and intentionally retrieves currently authorized bodies through the existing API. Raw conditions, parameters and deadline values are omitted from the stored plans.

The benchmark process loaded the factory before a later defensive comparison retained the minimum previous/future policy deadline when expiry occurs during a page. Its SQL, query counts and normal future-deadline result are unchanged; the workload's real deadline is twelve hours ahead. The edge case itself is verified separately with held real PostgreSQL queries. These measurements describe the unchanged normal query path, without claiming an additional run of that later comparison branch.

## Retention and cost interpretation

Each recipient has one durable head and at most 10,000 retained change rows through the normal appender. A seven-day cleanup target removes old version prefixes and advances the explicit retention floor. High-volume members can hit the row cap earlier; that intentionally requires a safe fresh snapshot rather than silently losing a range. Devices do not consume each other's journal entries.

Metadata is proportional to affected recipients and changes, not to stored message-body length. A normal new message records one entry for each current participant; initial membership and personal archive restoration can add coalescible entries. Generic permission changes enumerate affected memberships rather than scanning all registered users. A transaction touching many related users still has proportional work and may contend; deterministic recipient order does not promise that arbitrary surrounding SQL is deadlock-free.

The cleanup function locks at most 20 candidate heads, skips busy heads and deletes at most its requested 1–1,000-row budget. The existing realtime maintenance lifecycle supplies scheduling, finite batch limits and sanitized aggregate diagnostics. Cleanup takes head locks before journal locks, matching appends/read snapshots. Metadata deletion does not delete messages, participants or access generations. Logical deletion need not immediately shrink relation files; normal PostgreSQL vacuum/reuse remains necessary.

Background integrity checks apply to eligible visible/online browser tabs only. Registered accounts are not simultaneous tabs. For an average 75-second interval, 1,000 eligible tabs imply approximately 13.3 checks/second; 10,000 imply 133.3. These are arithmetic request-rate estimates, not tested service capacity. Exact intervals, failure backoff and client ownership are documented in the handover. Actual deployment cost depends on active tabs, changed-recipient fanout, journal rates, database sizing and query latency.

Storage projections should use the measured average row and relation sizes, separately identifying index/page/MVCC overhead. For example, 1,000 active members receiving 100 journal entries/day retain at most 700,000 entries over seven days before the per-user cap. At the measured tuple average that is about 71.2 MiB of heap tuples alone. Applying this small fixture's 318.755 allocated journal bytes/row gives about 212.8 MiB, excluding heads. This second figure includes index/page/MVCC effects and is a rough extrapolation: index packing, identifier length, workload mix and vacuum behavior can differ. Neither figure is a registered-user forecast or reserved storage requirement.

## Failed executions and limits

The first actual benchmark completed successfully; there is no failed benchmark execution to omit. Development integration coverage separately caught a test oracle sorting a text-cast version alias lexicographically; qualifying the bigint source column corrected that oracle. The production query already ordered the bigint column correctly. Existing 010/011 upgrade-readiness fixtures also needed the new 012 prerequisite before asserting readiness; business-preservation and missing-trigger assertions were retained. Those development failures are separate from the completed performance run.

Browser request counts, actual UI window/focus/scroll behavior and end-to-end recovery timing belong to the real recovery browser suite. See the handover for those results. This benchmark neither deploys to Railway nor changes production limits, authentication, dependencies or infrastructure.
