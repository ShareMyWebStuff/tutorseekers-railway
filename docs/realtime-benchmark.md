# Session monitor benchmark

The separate TS-RT-012 [push benchmark](messaging-push-benchmark.md), run with `npm run messaging:benchmark:push` against its explicitly guarded disposable database, exercises durable notification batches, concurrent claims, retries, lease recovery, consolidation, retention and permission-query cost. It uses real library encryption/VAPID against a controlled receiver, with no external provider delivery or OS-capacity claim. Its nine records preserve two validated initial workloads plus seven successful continuation workloads, and label a separate 10,000-row plan/storage sample. The initial failed invocation remains documented. See the [browser notification guide](browser-push-notifications.md) for deployment and platform limits; none of this changes the historical scheduler measurements below.

The separate [TS-RT-011 receipt benchmark](messaging-receipts-benchmark.md) measures actual body-proof delivery/read operations, the client acknowledgement coalescer, bounded set-based projections, compact coverage storage and existing-journal receipt recovery. Its eight collected workloads distinguish actual PostgreSQL statement/notification observations from simulated batching time and arithmetic scale estimates. Receipt evidence and capacity are separate from the session scheduler below.

The separate [TS-RT-010 presence benchmark](messaging-presence-benchmark.md) measures the actual bounded presence manager, subscription/recipient aggregation, expiry and cleanup, batched PostgreSQL authorization and ordinary-activity query cost. It distinguishes registered sources, opted-in adults and authorized subscriptions; its local results are not production capacity claims. Presence remains separate from the session-monitor measurements below.

The separate [TS-RT-009 typing benchmark](messaging-typing-benchmark.md) measures the actual ephemeral activity manager, bounded permission admission, multi-socket aggregation, expiry/disconnect cleanup and isolated PostgreSQL permission-query cost. Its simulated concurrent typists are distinct from registered accounts and from proven end-to-end production capacity.

The separate [TS-RT-008 recovery benchmark](messaging-recovery-benchmark.md) measures durable journal paging, current authorization, large inbox/history recovery, write/storage overhead and bounded retention cleanup. Its local workload and measurements do not change the session-monitor scope or capacity limits below.

TS-RT-003 replaces the TS-RT-002 scheduler's repeated full socket scans with an indexed minimum heap. This opt-in benchmark compares the historical scheduler from commit `a2c5e5864cc6f7719c50dc11b265738ec3d6d540` with the compiled current production implementation.

The historical source is preserved under `benchmarks/fixtures/` solely for reproducibility. Only its import paths were relocated. It is not part of the realtime production build and must not be used by the service.

## Reproduce

Use Node.js 24 and the repository's locked dependencies, then run from repository root:

```sh
npm ci
npm run realtime:benchmark
```

The command builds the production service, compiles the benchmark fixture/harness and runs both algorithms at 1,000, 2,000, 4,000, 8,000 and 20,000 simulated connections. It records three samples per size and reports medians. Raw JSON is written to ignored `dist/realtime-benchmark/results-both.json`. The historical 20k workload can take several minutes.

For separate before/after runs while developing a scheduler change:

```sh
npm run realtime:benchmark -- --implementation=baseline
npm run realtime:benchmark -- --implementation=current
```

These write `results-baseline.json` and `results-current.json` respectively. `--output=path/to/results.json` selects another output file. No test or benchmark configuration bypasses production authentication, and no database, network connection or external service is involved.

## Method

The harness uses simulated authenticated sockets with one session per socket and two devices per user. Initial expiry timestamps span 64 millisecond values, covering repeated identical deadlines. It uses an injected clock to make every connection expire together without waiting for real ticket/session durations. Validation is an in-memory store implementing the same authentication-store interface.

Measured workloads are registration, one middle socket removal, full removal, renewing all remaining socket deadlines through normal batch validation, simultaneous expiry, and disconnection after a database-validation failure. The revised full-removal workload uses the monitor's bulk mutation API, as the connection manager does; the historical scheduler performs the same disconnect loop without that unavailable API. Setup for the expiry and outage workloads is outside their timed regions.

Each workload stops the monitor and verifies that disconnect listeners and active native timer resources are released. The revised implementation also exposes frozen, internal diagnostic counters proving that tracked sockets, sessions and indexed expiry entries all reach zero. The historical scheduler's private maps are not exposed; its cleanup is checked through listeners/timers and its unchanged `stop()` implementation. These diagnostics are not HTTP endpoints or browser-visible state.

Timings include JavaScript runtime, timer and listener costs on the execution machine. JIT compilation, garbage collection, CPU contention and measurement resolution affect small values; the median limits single-run noise. Normal unit tests assert deterministic queue/scheduler invariants rather than brittle elapsed-time thresholds.

## Algorithmic change

| Operation | Historical scan scheduler | Indexed scheduler |
| --- | --- | --- |
| Register one socket | `O(n)` scan, temporary arrays and timer restart | `O(log n)` heap insertion; existing earliest timer retained |
| Remove one socket | `O(n)` scan of remaining sockets | `O(log n)` indexed deletion |
| Register/remove a burst of n sockets | `O(n²)` repeated scans | `O(n log n)`; bulk timer rescheduling coalesced |
| Read next expiry deadline | `O(n)` | `O(1)` minimum lookup |
| Update one verified expiry | Direct field update followed by repeated global batch scans | `O(log n)` indexed update |
| Expire k due sockets | Repeated global scans during removal | `O(k log n)` without scanning unrelated sockets |
| Disconnect all after database failure | `O(n²)` repeated expiry scans | `O(n)` snapshot, index/listener clear and disconnection |
| Retained expiry entries | No separate index; scans build temporary collections | Exactly one entry per monitored socket; eager deletion |
| Timers | Two shared timers, but frequent cancellation/recreation | Two shared timers; no timer per socket |

The measurements below describe scheduler work only. They are not end-to-end Socket.IO capacity, production user limits, online-presence measurements, database throughput, or a guarantee of event delivery.

## Recorded results

Recorded 14 December 2026 on win32 10.0.19045 x64, Node.js v24.10.0, Intel(R) Xeon(R) W-2135 CPU @ 3.70GHz. Values are median milliseconds from three samples for each implementation and size.

| Connections | Before registration | After registration | Before bulk removal | After bulk removal |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 36.90 | 3.39 | 28.46 | 1.98 |
| 2,000 | 137.75 | 6.16 | 121.63 | 2.95 |
| 4,000 | 408.28 | 3.12 | 408.91 | 4.11 |
| 8,000 | 1963.13 | 12.75 | 1709.00 | 14.94 |
| 20,000 | 14139.44 | 31.89 | 15084.78 | 41.80 |

| Workload | Connections | Before | After |
| --- | ---: | ---: | ---: |
| One removal | 1,000 | 0.092 | 0.082 |
| One removal | 2,000 | 0.130 | 0.023 |
| One removal | 4,000 | 0.223 | 0.018 |
| One removal | 8,000 | 0.561 | 0.014 |
| One removal | 20,000 | 1.546 | 0.013 |
| Expiry updates | 1,000 | 1.669 | 3.442 |
| Expiry updates | 2,000 | 4.108 | 5.001 |
| Expiry updates | 4,000 | 11.731 | 6.199 |
| Expiry updates | 8,000 | 44.813 | 19.159 |
| Expiry updates | 20,000 | 366.615 | 32.154 |
| Simultaneous expiry | 1,000 | 28.291 | 2.471 |
| Simultaneous expiry | 2,000 | 105.675 | 3.037 |
| Simultaneous expiry | 4,000 | 439.327 | 7.796 |
| Simultaneous expiry | 8,000 | 1789.450 | 20.710 |
| Simultaneous expiry | 20,000 | 14494.863 | 48.745 |
| Database failure | 1,000 | 27.371 | 1.234 |
| Database failure | 2,000 | 109.124 | 0.554 |
| Database failure | 4,000 | 437.979 | 1.354 |
| Database failure | 8,000 | 1981.810 | 2.399 |
| Database failure | 20,000 | 18277.520 | 4.895 |

Every sample ended with zero remaining disconnect listeners and zero active timer resources. Every revised sample also reported zero tracked sockets, sessions and indexed expiry entries after cleanup. No stale expiry entries were retained.

At 20k connections, registration decreased from 14,139.44 ms to 31.89 ms and bulk removal from 15,084.78 ms to 41.80 ms. Growing from 8k to 20k (2.5 times as many connections) increased revised registration by about 2.5 times and bulk removal by about 2.8 times; the historical increases were about 7.2 and 8.8 times respectively. Small-size JIT/GC variation is visible, so timings are not required to be monotonic and no fixed speedup is promised. The indexed operation-count regression tests substantiate the algorithmic improvement independently of these elapsed times.

The captured baseline was run first with the compiled harness in baseline mode while implementation work proceeded. The revised measurements were run afterwards with `npm run realtime:benchmark -- --implementation=current`, which rebuilt and loaded the actual compiled production monitor. The same fixtures, workloads, sizes and repetition count were used. Raw samples remain in the ignored `dist/realtime-benchmark/results-baseline.json` and `results-current.json`; a fresh default benchmark run produces a combined report.
