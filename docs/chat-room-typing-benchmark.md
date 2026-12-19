# Room typing manager benchmark — TS-CHAT-011A

This benchmark exercises the production `createRoomTypingManager`, its source validation, projection, bilateral filtering, expiry queue, scheduler and teardown. It does not substitute an independent projection implementation. The oracle runs after measurement. Controlled, fictional authenticated-source snapshots represent already-confirmed room authority; no database, HTTP server, browser or socket is created by this manager-level benchmark.

The TS-CHAT-011A results below measure finite bursts and transitions that drain scheduled work between steps. They do not prove scheduler liveness while new accepted input keeps arriving. [TS-CHAT-011B](ts-chat-011b-handover.md) adds sustained staggered activity, samples usable viewer frames before input stops and records its own fresh comparison against the 011A commit. Its continuous benchmark and fresh burst-preservation runs retain their own runtime/configuration and are not substituted into the historical table below.

The reviewed implementation is commit `9acc0fb7f3274986a11f145ef21bc6a76d06b1a9`. Its complete runtime source/dependency snapshot was preserved under ignored `dist/ts-chat-011a/baseline`. An initial actual-manager probe then established its 50/500-account baseline **before any production implementation changes**: three measured executions after one warmup, medians 22.932ms / 2,094.896ms, with 158,710 / 16,187,110 retained projection characters. The full comparison below uses that immutable implementation and the final, identical benchmark harness; it does not substitute the initial probe's slightly different fixture identifiers into the comparison.

## Distributed mixed workloads — TS-CHAT-011C

[TS-CHAT-011C](ts-chat-011c-handover.md) uses reviewed baseline `992345b` and extends the existing limited-stop fixture with distributed starts/stops, continuous/alternating account shares, deterministic round-robin and seeded ordering, mixed cross-room activity and security controls. All existing finite and continuous scenarios remain available. Its current results and exact commands belong in the dedicated handover; earlier tables below retain their historical implementation labels.

```text
npm run perf:chat-typing -- --continuous --scenarios sustained-mixed-activity --sizes 50,100,250,500,1000 --continuous-percent 100,90,75,50,25 --activity-pattern round-robin,seeded --mixed-seconds 9 --primary-seconds 36 --seed 2026 --jitter-percent 5 --iterations 1 --warmup 0 --output dist/ts-chat-011c/my-mixed-matrix.json
npm run perf:chat-typing -- --continuous --scenarios mixed-cross-room-fairness,mixed-security-invalidation --sizes 1000 --continuous-percent 50 --activity-pattern round-robin,seeded --primary-seconds 36 --seed 2026 --jitter-percent 5 --iterations 1 --warmup 0 --output dist/ts-chat-011c/my-mixed-controls.json
npm run perf:chat-typing -- --continuous --scenarios original-mixed-reproduction --sizes 1000 --original-seconds 9 --seed 0 --jitter-percent 0 --iterations 1 --warmup 0 --output dist/ts-chat-011c/my-original-mixed-replay.json
```

The first command selects 50 combinations, with every 1,000-account window lasting at least 30 seconds; each sample also has two genuine setup cycles. Requested percentages are rounded to whole source counts, and actual continuous/alternating percentages are recorded. `--module` selects the actual baseline/candidate factory. For a baseline comparison, archive the full reviewed `realtime/src` and `shared` trees, including the population dependency, rather than pairing an old manager with the current index. The handover scopes its ten-case 50/50 baseline comparison separately from the complete current matrix. Existing result files are refused.

Required delivery is measured before input stops using independent source activation identities and source lease histories. Every permitted captured cohort is filtered by current stops, expiry and authority; restarting an account does not restore a withdrawn activation. A genuinely pending older renewal may complete while a newer arrival still needs its bounded follow-up, and each obligation retains its own age. Merely emitting an old safe subset cannot qualify an update that it does not fulfil. Stopped names, inflated unnamed counts and overlong deadlines fail safety independently of progress. Transient changes that return to the exact already-delivered projection require no duplicate frame. Device/account aggregation, viewer exclusions and model-contract failures are documented separately from production scheduler results.

New mixed cross-room fixtures interleave each room's source phases proportionally in both setup and measurement. The busy room therefore continues ordinary input while smaller rooms act, and the artifact reports the actual maximum input gap for every room. Legacy B scenarios keep their existing producer ordering.

Mixed native windows record input, acknowledgements, controls, authority, frames and observations in bounded insertion order with their original monotonic and wall-clock times. The immutable initial descriptor is cloned before measurement. The trace seals before input stops; real quiet settlement and native cleanup finish before strict expected-model replay. Replay preserves the captured timestamps and cannot count later settling frames. Overflow, observer and replay failures invalidate the window. Default capacity is two million records; cleanup releases the records and descriptor. Result artifacts report counts and phase metrics rather than retaining every packet.

Live native callback, CPU and heap measurements include producer and compact recorder overhead. Collector setup and offline model wall time, CPU, heap and RSS have separate phase records; model execution time is not passed off as delivery latency. Retained projection bytes measure only manager strings, while live heap includes the bounded validation trace. The dedicated handover preserves earlier inline-model timing failures and source provenance alongside the qualified capture/replay measurements. The finite manager comparison and callback categories provide separate context.

The retained global `scalarOracleAndLatestFrameObserverIncludedInCpu` flag describes the older online scalar path. For mixed capture/replay samples, use the explicit `observationExecution`, `captureMemoryDefinition`, `collectorMetrics` and `modelReplay` fields to interpret the phases; the flag does not mean offline model CPU is included in live timing.

## Expanded continuous workloads — TS-CHAT-011B

The finite-burst results below remain historical TS-CHAT-011A evidence. The current [011B handover](ts-chat-011b-handover.md) separates the completed 7f3ddf4 measurements from the expanded follow-up and its current qualification. A draft follow-up is not a completed validation claim.

The original entrypoint retains all finite scenarios and exposes the actual production scheduler through `--continuous`. These commands reproduce the current normal matrix and six expanded windows respectively:

```text
npm run perf:chat-typing -- --continuous --scenarios staggered-continuous-refresh,sustained-busy-room,continuous-multiple-rooms --sizes 50,100,250,500,1000 --seconds 9 --primary-seconds 36 --refresh-ms 3000 --seed 0 --jitter-percent 0 --iterations 3 --warmup 1 --output dist/ts-chat-011b-followup/my-current-native.json
npm run perf:chat-typing -- --continuous --scenarios mixed-start-stop-refresh,continuous-authority-renewal,security-invalidation-during-continuous-work --sizes 1000 --transition-seconds 12 --authority-seconds 12 --refresh-ms 3000 --authority-refresh-ms 701 --iterations 2 --warmup 0 --seed 2026 --jitter-percent 5 --output dist/ts-chat-011b-followup/my-transition-native.json
```

Supported names are `staggered-continuous-refresh`, `sustained-busy-room`, `continuous-multiple-rooms`, `mixed-start-stop-refresh`, `continuous-authority-renewal` and `security-invalidation-during-continuous-work`. The ordinary default selects staggered, largest busy-room and four-small-room cases. Transition and authority cases are explicit or included by `--scenarios all`; `--transition-seconds` and `--authority-seconds` set their separate durations. The existing `--cross-room-only` and `--no-cross-room` controls remain available. `--module` selects an immutable actual baseline or candidate runtime; `--label` identifies it. Existing output files are refused.

The configurable refresh budget is 2,500–3,200ms with 0–10% interval jitter; the fixed deterministic seed controls participant ordering and jitter. Production timings are unchanged. `--authority-refresh-ms` (default 701ms) adds deliberate equivalent-authority stress requests in that selected fixture; it does not change the production occupancy owner's fixed 30-second renewal. The primary 1,000-account workload remains at least 30 seconds across multiple eight-second source periods and a real authoritative renewal.

Two real staggered input cycles establish phase-aligned source ages before measurement. Setup, initial publication, sustained input, separate post-input settlement and cleanup are distinct. The handover also reports the separate literal original simultaneous-start real-timer replay. Required presentation/deadline updates use independent fixture oracles; empty or overlong-expiry publications cannot substitute for a valid required frame. All authorised reader subscriptions remain in the denominator when a producer stops or withdraws sharing. Per-pass aggregate abandonment reasons, actual input spacing, accepted/rejected/suppressed slots, first/middle/final progress, latency percentiles, queue/concurrency, outbound frames, CPU/memory and resource cleanup are reported. A quiet settlement never rescues a failed live observation.

## Reproduction

```text
npm run perf:chat-typing
npm run perf:chat-typing -- --sizes 50,500 --scenarios fully-active --iterations 3 --warmup 1 --output dist/ts-chat-011a/my-run.json
npm run perf:chat-typing -- --module dist/ts-chat-011a/baseline/realtime/src/messaging/room-typing.ts --label reviewed-baseline --output dist/ts-chat-011a/my-before.json
```

The default runs all eight sizes and fourteen scenarios with one warmup and three measured executions **per scenario and size**. A fresh output name is generated by default; explicitly named existing evidence files are refused. `--module` loads the selected real manager and its normal runtime imports. The ignored baseline snapshot is available in the validation workspace; on a different checkout, extract the reviewed commit's `realtime/src` and `shared` trees into that additive snapshot directory without replacing the current working tree. No checkout, branch mutation, history rewriting or production resource is required by the benchmark itself.

The actual complete validation commands were:

```text
node dist/ts-chat-011a/run-benchmark.cjs before
node dist/ts-chat-011a/run-benchmark.cjs after
```

That ignored evidence wrapper invokes the public benchmark with `--sizes 3,10,25,50,100,250,500,1000 --iterations 3 --warmup 1`, records exact argv, stdout, exit code and wall duration, and selects only the module/output/label for before versus after. The full argv are retained in the corresponding `.command.json` files. The public npm commands above reproduce its workload without requiring the wrapper.

## Configuration and measurement boundaries

Node v24.10.0, win32 10.0.19045/x64, Intel(R) Xeon(R) W-2135 CPU @ 3.70GHz, 12 logical CPUs, 68,376,317,952 bytes system RAM. Explicit GC was available. Both runs used the same machine, harness SHA-256 `bcb05fe71ddc990dff6a2b84f4bc62b0350263aa569d162ff160802ccd810a94`, sizes, scenario order, warmup/repetition counts and activity clock. The root reserved this CPU window without concurrent browser/build/test commands; developer services were preserved. Original module SHA-256: `2319eed724f198c7a6c2c0263148bac3ee1723cf5b25615777cd4a759229ec63`; corrected module SHA-256: `000ef387bfe8351fe338e97c6ba2dac33864b9fb85c6973742a74840835e48d6`.

Fixture construction, already-authorised snapshot preparation, pre-existing activity needed by stop/start/departure scenarios, forced GC, oracle assertions, storage accounting and final shutdown are outside the timed publication window. Packet admission, scheduled publication, controlled deadline processing, real event-loop continuation, required refreshes and the selected transition are inside it. Setup cost is deliberately excluded from a transition measurement; it still executes the actual manager and must drain cleanly before measurement begins.

`durationMs` is elapsed publication/transition work, including genuine yielding. Each injected timeout/immediate callback and direct packet-admission/stop/departure call group is timed; `maximumSynchronousMs` is the largest such synchronous section. A bounded, real `setImmediate` heartbeat records its maximum callback latency independently of the controlled activity clock. Logical timer driving can execute multiple due callbacks before a real event-loop turn, particularly for the original continuous-refresh/revocation cases: heartbeat delay is therefore a controlled driver observation, not socket/network latency. The corrected scheduler's own turn counters are also retained. There is no hardware-dependent test assertion.

Each sample records user/system CPU, heap before/after, RSS, heap after forced GC, source/account counts, outgoing/coalesced events, architectural typing-database-operation count, all available manager diagnostics, current timers/queued/active work, first event per room and complete cleanup counts. Retained projection size is the exact sum of UTF-8 bytes and characters in live viewers' `stamp.projection` and `stamp.fingerprint` strings. It is not an estimate of V8's string/object layout. Heap and GC deltas have runtime noise and are reported separately; no zero-byte memory-leak claim is made.

Account labels and initial arrivals follow stable account-index order. Sorted input gives the original implementation a favourable sorting case; the comparison remains identical before and after. Three samples support a controlled median; nearest-rank p95 with three samples equals the maximum, rather than establishing a production tail-latency SLO.

## Fully active rooms: before and after

All rows use one active source per account and one current viewer subscription per account. Maximum heartbeat delay is shown original → corrected. The correctness/cleanup columns refer to this fully-active scenario; the separate revocation finding is reported below.

| Room size | Active typists | Original median ms | Corrected median ms | Improvement | Original retained bytes | Corrected retained bytes | Maximum event-loop delay ms | Authorised correctness | Cleanup |
|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| 3 | 3 | 0.269 | 0.189 | 29.576% | 531 | 261 | 0.619 → 0.272 | PASS/PASS | PASS/PASS |
| 10 | 10 | 0.965 | 0.279 | 71.058% | 6,320 | 870 | 1.089 → 0.396 | PASS/PASS | PASS/PASS |
| 25 | 25 | 4.961 | 0.460 | 90.723% | 40,560 | 2,225 | 5.202 → 0.564 | PASS/PASS | PASS/PASS |
| 50 | 50 | 19.920 | 0.754 | 96.213% | 163,610 | 4,450 | 20.351 → 0.869 | PASS/PASS | PASS/PASS |
| 100 | 100 | 79.434 | 1.532 | 98.071% | 657,210 | 8,900 | 119.795 → 2.041 | PASS/PASS | PASS/PASS |
| 250 | 250 | 490.031 | 3.516 | 99.282% | 4,155,610 | 22,750 | 541.533 → 2.821 | PASS/PASS | PASS/PASS |
| 500 | 500 | 2,026.719 | 6.353 | 99.687% | 16,686,110 | 45,500 | 2,044.497 → 4.546 | PASS/PASS | PASS/PASS |
| 1000 | 1000 | 8,182.085 | 13.641 | 99.833% | 66,872,110 | 91,000 | 8,237.912 → 10.276 | PASS/PASS | PASS/PASS |

At 500 fully-active accounts, median publication improved **99.687%**, and retained viewer projection strings fell **99.727%**. Both requested 90% targets were met. No complete participant population is retained per viewer. The table is measured evidence from this ticket, rather than the independent review's different machine.

## Publication duration percentiles

These are elapsed fully-active publication windows from the same three measured samples used for each median above. With three samples, nearest-rank p95 equals the maximum. They include yielded processing and are distinct from the single synchronous-section and heartbeat measurements below; they do not establish a production tail-latency SLO.

| Accounts | Original p95 ms | Corrected p95 ms | Original maximum ms | Corrected maximum ms |
|---:|---:|---:|---:|---:|
| 3 | 0.422 | 0.198 | 0.422 | 0.198 |
| 10 | 1.004 | 0.312 | 1.004 | 0.312 |
| 25 | 5.105 | 0.488 | 5.105 | 0.488 |
| 50 | 20.233 | 0.782 | 20.233 | 0.782 |
| 100 | 119.680 | 1.925 | 119.680 | 1.925 |
| 250 | 525.936 | 3.744 | 525.936 | 3.744 |
| 500 | 2028.053 | 6.807 | 2028.053 | 6.807 |
| 1000 | 8205.799 | 16.659 | 8205.799 | 16.659 |

## Responsiveness, CPU and heap

The following table gives the fully-active median measured CPU and post-GC heap delta, plus the **worst measured synchronous section across all fourteen scenarios** at each room size. Negative heap deltas, if present, reflect GC/runtime noise rather than negative allocation.

CPU counter resolution and scheduling affect the smallest samples; a zero measured CPU delta does not imply free work.

| Accounts | Worst synchronous section ms, original → corrected | Fully-active median CPU ms, original → corrected | Fully-active retained heap delta KiB, original → corrected |
|---:|---|---|---|
| 3 | 0.264 → 0.322 | 0.000 → 0.000 | 3.250 → 3.672 |
| 10 | 2.141 → 0.323 | 0.000 → 0.000 | 13.773 → 7.516 |
| 25 | 11.095 → 0.640 | 0.000 → 0.000 | 49.922 → 15.172 |
| 50 | 47.710 → 2.249 | 16.000 → 0.000 | 179.328 → 28.336 |
| 100 | 193.200 → 2.428 | 78.000 → 0.000 | 717.438 → 54.477 |
| 250 | 1,136.676 → 2.991 | 516.000 → 0.000 | 4,141.695 → 125.922 |
| 500 | 4,874.186 → 6.936 | 2,031.000 → 15.000 | 16,455.594 → 247.992 |
| 1000 | 19,153.611 → 11.120 | 8,220.000 → 16.000 | 65,574.953 → 502.508 |

Every measured synchronous section across all 112 corrected scenario/size records was below 20ms; the maximum was 11.120ms. No >50ms synchronous outlier was observed. Maximum real heartbeat delay across the matrix was 12.590ms.

The corrected manager's lifetime turn diagnostic, including authority-index setup outside the transition timing window, peaked at 6.604ms across the measured fixtures. Warmups separately peaked at 11.019ms synchronous and 13.171ms heartbeat delay; they are excluded from the median/p95 comparison.

In the 1,000-account plus two small-room workload, the worst first frame for either small room was 8,344.507ms originally and 10.168ms after correction. This is direct manager-emission timing under the controlled simultaneous burst; it is not a network-latency SLO.

## Complete scenario coverage

Each size runs A–N. The multiple-room scenario includes one room of the listed size plus two independent three-account rooms, so it exercises large/small-room coexistence without changing the meaning of the primary room size. The multiple-device scenario has two authenticated sources/viewers per account; 1,000 accounts therefore use exactly the existing 2,000-candidate limit. No production capacity limit is raised.

Sparse blocks add one pair per ten accounts. Dense blocks add unique bilateral pairs up to the reader's existing 20,000-row limit; at small sizes every pair can be blocked, while large-room density is capped by the real supported authority limit. Non-sharing cases withhold typing consent from every third account. The block oracle checks exact names/counts after self exclusion and deduplication.

| Scenario | Original size records passed/failed | Corrected size records passed/failed | Corrected cleanup |
|---|---|---|---|
| A. One active typist | 8/0 | 8/0 | PASS |
| B. Approximately 10% active | 8/0 | 8/0 | PASS |
| C. Approximately 50% active | 8/0 | 8/0 | PASS |
| D. All accounts active | 8/0 | 8/0 | PASS |
| E. One account stopping | 8/0 | 8/0 | PASS |
| F. One account starting in a busy room | 8/0 | 8/0 | PASS |
| G. Three normal 3-second refreshes | 8/0 | 8/0 | PASS |
| H. Sparse bilateral blocks | 8/0 | 8/0 | PASS |
| I. Dense blocks within the supported bound | 8/0 | 8/0 | PASS |
| J. Typing consent withheld | 8/0 | 8/0 | PASS |
| K. Two devices/account; one stops | 8/0 | 8/0 | PASS |
| L. Large room plus two small rooms | 8/0 | 8/0 | PASS |
| M. Revocation during publication | 0/8 | 8/0 | PASS |
| N. Complete departure | 8/0 | 8/0 | PASS |

Security revocation occurs synchronously from the first emitted frame: the target's current-source predicate becomes false and the real manager's `invalidateUser` is called. Every subsequent frame delivered to a still-current viewer is checked after measurement, including intermediate frames, rather than checking only the final correction. The reviewed implementation reuses its old active array for subsequent viewers and publishes stale names/counts. The corrected manager abandons obsolete room work before the next publication. Original failures are retained and the baseline command exits nonzero; they are not recast as benchmark passes. Separate deterministic authority regressions also cover revoked viewers and other eligibility changes.

The original complete matrix finished with 104 passing / 8 failing scenario-size records, no cleanup failures, exit 1, wall 906.517s. The corrected complete matrix finished with 112 passing / 0 failing records, no cleanup failures, exit 0, wall 11.594s. Each complete command executed 112 warmups and 336 measured runs; all warmup results and their failures are retained too. No scenario was skipped. All corrected samples ended with zero sources, account indexes, room/work indexes, viewer projections, expiry entries, timers, immediate handles, pending work and active work after shutdown. No database resource was created.

## Evidence and scope

Ignored evidence retained in the validation workspace:

- `dist/ts-chat-011a/baseline/snapshot.json`: reviewed implementation capture/hash.
- `dist/ts-chat-011a/baseline-quick.json`: actual pre-change 50/500 probe.
- `dist/ts-chat-011a/before-final-matrix.json`, `.log`, `.command.json`: all original warmups, measured samples, failures, cleanup and exact command duration.
- `dist/ts-chat-011a/after-final-matrix.json`, `.log`, `.command.json`: complete corrected execution.
- `dist/ts-chat-011a/benchmark-comparison.json`: mechanically derived comparison and acceptance evidence.

Earlier development smoke/type/lint results and corrections remain in `dist/ts-chat-011a/benchmark-ledger.json`; none are substituted for the complete final matrix. These manager-level results complement the separate real browser 3/10/25/50 cohorts, PostgreSQL integration suites and complete private-typing browser regression recorded in [the corrective handover](ts-chat-011a-handover.md).

The benchmark's zero database-operation diagnostic is architectural: the production typing manager has no SQL dependency and these fixtures create no database connection. Independent browser durable fingerprints and PostgreSQL-notification observations supply integration evidence. No database proxy, socket throughput, production capacity, cross-replica distribution or long-duration memory stability is claimed. Single-replica deployment and the existing consent/authority model remain unchanged.
