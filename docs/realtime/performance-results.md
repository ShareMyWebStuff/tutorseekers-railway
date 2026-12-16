# TS-RT-014 measured performance results

Assessment: **AMBER for a controlled small launch after the documented operational gates.** The local exercise did not meet the 1,000-user/50-message-per-second target or the 200-message-per-second burst target. It does not establish capacity for 100,000 registered users. Passing functional checks, failed capacity results and untested boundaries are recorded separately below.

## Initial environment and clean baseline

16 December 2026; clean baseline commit `0ec1ef56c15c3ecf8c347b7349ba124c3eba9765`. Node24.10.0, Next16.5.1, Better Auth1.7.30, PostgreSQL client8.23.1, Socket.IO4.8.4, TypeScript5.9.3. Windows10 x64 host, XeonW-2135 at3.70GHz,12 logical CPUs and64GiB physical memory; approximately28GiB free at the initial sample. Docker reported12 CPUs and2,066,677,760 bytes total memory. The new task PostgreSQL17/PostGIS3.7 container was capped at2 CPUs/512MiB, with64MiB shared buffers,2MiB work memory,64MiB maintenance memory and100 maximum connections. Existing local services remained running.

Before runtime edits, 1,083 unit tests, 268 messaging PostgreSQL tests and67 realtime PostgreSQL tests passed. Lint, all three existing type checks and both production builds passed. The baseline web build is `ydaWawvQQpCT8sRr7I6NP`. Exact command logs and exit metadata are under `dist/ts-rt-014/baseline-*`. These checks establish a functional baseline, not load capacity.

## Executed initial measurements

| Workload | Actual result | Evidence and boundary |
| --- | --- | --- |
| SMALL seed | 100 users,200 conversations,2,000 messages exactly | `dist/ts-rt-014/seed-small-check.json`; all triggers/constraints enabled |
| Actual internal SQL | 63 sanitized production-query plans passed; genuine credential sessions, guardian allowed and outsider denied | Same seed evidence; this is not HTTP/Socket.IO capacity |
| Notification smoke | 10 distinct recipients,15 canonical source sends, six intents consolidated into one email batch, all final queues empty | `notification-small-v2.result.json`; two independent processor owners, fake providers only |
| HTTP/socket smoke | 10 genuine HTTP logins and connected users;20 messages committed and received; no missing/duplicate/unauthorised/unread discrepancies | `dist/performance/baseline/smoke-v1/result.json`;10-second steady window at2 offered messages/s |

The initial HTTP/socket smoke reported submission p95=173ms, list66ms, history92ms, unread35ms, socket signal p95=160ms/p99=203ms, typing19ms and read invalidation251ms. Histograms use conservative1ms upper bounds and small sample populations. These low-load values do not establish the corresponding objectives under1,000-user target load.

The notification smoke's setup took3.311s and measured mixed-failure processing10.422s, including a real controlled10-second provider timeout. Eight encrypted/VAPID-verified push requests produced201×5,500×1,429×1 and410×1; email recorded nine physical requests and five unique logical acceptances, maximum active two. Read/opt-out/suspended recipients had no capture acceptance, abandoned leases recovered, a held email did not starve push, and no idle-in-transaction provider wait was observed. Scheduled-delay advancement is a separate programmatic fixture operation, not external delivery latency.

## Completed follow-up measurements

All workloads below use the same candidate web build `VplASQMbQfn2XiBp57sb8`, except the explicitly marked original build. Credential preparation is outside the traffic window. The two-CPU and eight-CPU profiles both retain the 512 MiB database memory limit.

| Workload | Observed result | Status and evidence |
| --- | --- | --- |
| Original build, 100 users, SMALL, 10 offered/s for 60 s | 600 commits, 100 minimum connections, zero correctness/error discrepancies; submission p95 120 ms | Overall FAIL: harness shutdown compatibility; `baseline/100-v1` |
| Candidate, 100 users, SMALL, 10 offered/s for 60 s | 600 commits, 100 minimum connections, zero discrepancies; submission p95 105 ms | Correctness/runtime/cleanup PASS; strict completed-rate target FAIL at 9.99920/s; `candidate/100-v1` |
| Candidate, 500 users, MEDIUM, two CPUs, 25 offered/s for 120 s | 2,145 commits, 855 unsubmitted offers, 17.19653 completed/s, submission p95 4,632 ms | FAIL throughput and latency; no correctness discrepancy; `candidate/500-v1` |
| Candidate, 500 users, MEDIUM, eight CPUs, same 25/s and 120 s | All 3,000 commits, zero shedding/discrepancies, submission p95 174 ms | All latency objectives PASS in this scope; strict completed-rate FAIL at 24.99027/s; `candidate/500-cpu8-v1` |
| Candidate, 1,000 idle users, MEDIUM, two CPUs | All 1,000 connections held for 60 s; no traffic in the window | PASS connection overhead only; `candidate/idle-1000-v1` |
| Candidate target, 1,000 users, MEDIUM, eight CPUs, 50 offered/s for 900 s | All 1,000 held; 43,515 attempts/responses/stored matches from 45,000 offers, 1,485 shed; submission p95 1,817 ms | FAIL latency/throughput; final unread verification BLOCKED by harness memory guard; `candidate/target-1000-v1` |
| MEDIUM actual production SQL | 171 read ANALYZE plans plus 32 estimated plans; all 203 collected successfully | PASS collection, not an HTTP latency/capacity claim; `candidate/medium-plans-v1` |
| Long history, MEDIUM, two CPUs | 10,012 snapshot messages over 201 pages, zero missing/duplicate/order errors; concurrent arrival visible | PASS, with one real 60-second admission pause; `candidate/history-v2` |
| Separate current unread postcheck | All 1,000 target accounts authenticated, compared against canonical unread state and signed out; zero discrepancies/errors | PASS functional check only; `dist/ts-rt-014/post-target-unread-v1.result.json`; original target remains FAIL/NOT VERIFIED |
| Notification load, 1,000 recipients | 1,005 canonical source messages; default-policy drain completed 1,957 logical batches in 67.931 s; all final queues empty | PASS controlled worker load; `candidate/notifications-1000-v2`; no external delivery |
| Final held-provider control | New SMALL fixture, post-query hold/quiescence fence, zero idle transactions, independent push progress and final empty queues | PASS; `candidate/worker-fence-small-v3`; no capacity claim |
| Real browser, desktop and 320 px | Eight older pages per viewport; at most 300 ordered unique rows; live DOM insertion, composer input and no horizontal overflow | PASS measured subset; `candidate/browser-v3`; caret, Tab navigation, screen-reader and scroll-anchor preservation unverified |
| Two realtime instances | Three distinct commits persisted/received; cross-instance receipt/read, outage recovery, reconnect to another instance and restart all passed | PASS durable WebSocket scope; `candidate/multi-instance-v1`; typing/presence parity and polling affinity unsupported/unverified |
| Independent sessions and shared tabs | Two independent sessions/three tabs; unread/read state reconciled; signing out one disconnected its tabs and preserved the other session | PASS Node-client functional scope; `candidate/sessions-v1` |
| Listener and database disruption | Listener replacement and exact-owned-container pause recovered; liveness 200/readiness 503 during pause; restore confirmed in 1,485.34 ms | PASS; `candidate/resilience-v2`; restricted-context v1 retains a blocked Docker pause |
| Controlled burst, 200 connections, 200 offered/s for 15 s | 3,000 offers, 833 exact commits, 2,167 generator deferrals; 48.50856 completed/s; send p95 1,571 ms | FAIL throughput/latency; complete consistency PASS; `candidate/burst-v1` |
| Highly active recipient, 99 authorised senders, 100 connections, 60 s | 1,044 exact commits from 1,200 offers; 156 shed; 16.24087 completed/s; send p95 5,119 ms | FAIL throughput/latency; all 100 unread checks/privacy/persistence PASS; `candidate/recipient-v1` |
| Representative short soak, 100 users, MEDIUM, eight CPUs, 300 s | All 3,000 commits, zero shedding/errors/discrepancies, all latency objectives PASS; send p95 97 ms | Overall strict rate FAIL: 9.999692589/s versus 10/s including 9.2284 ms tail; `candidate/soak-v1`; not a full-hour test |

Public paths in this table are relative to `dist/performance/` and contain `result.json` and `summary.md`. Failed predecessors remain separately retained.

### Resource and query observations

The MEDIUM fixture contains exactly 10,000 users, 10,000 conversations and 100,000 initial messages. Seeding completed in 628.799 seconds with every constraint/trigger enabled. Its verified distribution includes 4,499 tutors, 4,501 adult students, 500 minors and 500 guardians; 1,266 accounts have no conversation. The raw private-cursor unread candidate count is not the canonical UI unread total.

At 500 users on two CPUs, the database reached 212.42% reported CPU relative to one core; the web pool reached its configured 10 connections with 86–90 waiting acquisitions and a 1,283.52 ms maximum acquisition wait. The database connection sample peaked at 18, with at most one observed lock waiter. The CPU ceiling and pool queue explain the degraded throughput more directly than a missing history index. Increasing the pool while the database is CPU-bound would not establish more capacity.

The guarded eight-CPU experiment changed only the owned disposable container after all its load sessions stopped. The VM reports 12 logical CPUs; four remain outside that quota. Memory stayed 536,870,912 bytes, the container did not restart and all four original normal containers retained their IDs, running state and resource limits. The single pre-change normal-service sample is not a guarantee of future idle capacity. Exact evidence is `dist/ts-rt-014/cpu-resource-adjustment-v2.json`. The matching eight-CPU workload used at most 72.33% reported database memory and 406.88% CPU in its samples. This is a resource-profile comparison with accumulated fixture state, not a code-only speedup or Railway sizing claim.

Actual production statement counts changed from 10 to 8 for lists, 20 to 18 for history and 9 to 7 for unread totals. Three transaction-local timeout statements became one static SELECT set_config call, preserving the 5 s statement, 2 s lock and 10 s idle-in-transaction limits. Account/session locks, retries and the final session recheck remain intact. A pinned physical PostgreSQL connection verified restoration after commit, SQL-error rollback and subsequent reuse.

The warm MEDIUM plans used existing indexes, with no temporary spills or JIT. The longest sampled reads were inbox execution 30.210 ms/planning 7.552 ms and unread execution 24.266 ms/planning 7.691 ms. History data selection was about 0.37 ms, while the full internal authorized history flow took approximately 18–26 ms across 18 statements. Hot-member row estimates were skewed; this does not alone justify a new index or disabling JIT. These cache-hit plans do not establish cold-disk or one-million-message behavior.

Owned relation storage was 143,253,504 bytes (136.62 MiB), already including 77,062,144 bytes of indexes (73.49 MiB); do not add the index subset again. The recovery journal accounted for 79,560,704 bytes including its indexes, approximately 55.5% of the total. No migration/index was added. LARGE storage, WAL/maintenance costs and fragmented large receipt ranges remain unmeasured.

The candidate 100-user report collected eight real aggregate telemetry records: two each for web requests, database and process metrics, plus realtime startup/60-second snapshots. Optional worker lanes were disabled. Whole-process resource maxima include preparation/ramp and cannot be treated as steady-window-only CPU or loop-delay percentiles.

## Measured latency distributions

Each cell is **p50 / p95 / p99 in milliseconds**. Columns identify actual concurrency and database CPU quota. Histograms use conservative 1 ms upper bounds. HTTP login preparation is excluded. Small typing/receipt populations are descriptive, not a population guarantee; raw sample counts remain in each result.

| Operation | Original 100 / 2 CPU | Candidate 100 / 2 CPU | Candidate 500 / 2 CPU | Candidate 500 / 8 CPU | Candidate 1,000 / 8 CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Message submission | 85 / 120 / 170 | 82 / 105 / 160 | 3983 / 4632 / 4872 | 92 / 174 / 353 | 723 / 1817 / 2373 |
| Conversation list | 35 / 56 / 196 | 32 / 44 / 147 | 3032 / 3498 / 3797 | 36 / 87 / 175 | 547 / 1395 / 2128 |
| History | 45 / 65 / 108 | 43 / 58 / 76 | 3083 / 3602 / 3797 | 49 / 98 / 197 | 536 / 1398 / 1856 |
| Unread | 33 / 44 / 88 | 30 / 41 / 83 | 2993 / 3526 / 3812 | 34 / 60 / 110 | 531 / 1413 / 1978 |
| Socket delivery | 76 / 107 / 152 | 75 / 92 / 149 | 3242 / 3783 / 4087 | 83 / 157 / 293 | 590 / 1468 / 1926 |
| Typing start | 10 / 88 / 88 | 10 / 37 / 37 | 44 / 88 / 91 | 12 / 34 / 51 | 17 / 27 / 63 |
| Read propagation | 141 / 141 / 141 | 108 / 122 / 122 | 2166 / 2166 / 2166 | 116 / 152 / 152 | 653 / 2814 / 3094 |

The 100-user columns use SMALL; the 500/1,000 columns use MEDIUM. The original 100-user traffic passed but its overall run failed harness shutdown compatibility. The candidate 100-user run verified runtime/cleanup and correctness but its strict completed-rate row failed. The 500-user eight-CPU run remains overall FAIL at 24.99027/s versus 25/s. The 1,000-user run failed latency/rate and its final verifier was incomplete. These columns do not turn those runs into fully qualified passing capacity. Fixture mutation, cache state and CPU changes prevent a code-only causal speedup claim.

## Target ledger

| Metric | Target | Actual | Status | Evidence |
| --- | --- | --- | --- | --- |
| LARGE dataset | 100,000 users/100,000 conversations/1,000,000 messages | Not executed; SMALL and MEDIUM verified | NOT TESTED | Generator support is not a completed LARGE measurement |
| Idle concurrent connections | 1,000 | 1,000 minimum for 60 s | PASS | candidate/idle-1000-v1; traffic capacity separate |
| Active target workload | 1,000 / 50 messages per second / 900 s | 1,000 held for 900 s; latency/rate objectives missed | FAIL | candidate/target-1000-v1 |
| Sustained message throughput | 50/s for 15 minutes | 48.322 accepted responses/s in-window; 1,485 offers shed; complete final verification blocked | FAIL | candidate/target-1000-v1 |
| Burst message throughput | 200/s | 48.50856 completed/s from 833 exact commits; 2,167 of 3,000 offers deferred | FAIL | candidate/burst-v1; generator did not submit a full 200 incoming/s |
| Hot-recipient fan-in | Consistent state and configured 20/s | Consistency PASS; 16.24087/s with p95 send 5,119 ms and 156 shed | FAIL | candidate/recipient-v1; 99 authorised senders and 100 unread checks |
| Submission latency at target load | p95 < 300 ms | 1,817 ms | FAIL | 43,515 submission samples; candidate/target-1000-v1 |
| List/history latency at target load | p95 < 500 ms | 1,395 / 1,398 ms | FAIL | candidate/target-1000-v1 |
| Unread latency at target load | p95 < 200 ms | 1,413 ms | FAIL | candidate/target-1000-v1 |
| Socket delivery at target load | p95 < 1,000 ms / p99 < 2,000 ms | 1,468 / 1,926 ms | FAIL | p95 fails; p99 passes; candidate/target-1000-v1 |
| Typing start propagation under load | p95 < 1,000 ms | 27 ms, 180 matched pilot observations | PASS | Not a cross-instance activity test |
| Read propagation under load | p95 < 1,000 ms | 2,814 ms, 20 pilot observations | FAIL | candidate/target-1000-v1 |
| Unexpected HTTP failure rate in traffic window | < 0.1% | 0 / 60,044 | PASS | Final verification cancellations are separate |
| Complete target consistency verification | Zero discrepancies with all checks complete | 43,515 persisted matches; 896 unread checks aborted | BLOCKED | Controller memory guard, not a successful full verification |
| Separate current-state unread verification | Zero discrepancies for all 1,000 target accounts | 1,000 verified, zero errors/discrepancies; read/preferences unchanged | PASS | post-target-unread-v1; does not change the original target disposition |
| Two-instance durable delivery/recovery | No lost/duplicate/private outsider delivery | Three exact commits, permitted receipts/read, restart/reconnect passed | PASS | candidate/multi-instance-v1; ephemeral activity and polling affinity excluded |
| Multiple sessions and revocation | Shared read state; selective session logout | Two independent sessions/three tabs passed | PASS | candidate/sessions-v1; Node clients, not a DOM claim |
| Local dependency recovery | Recover readiness and exact message state | Listener and bounded 1.485 s pause passed | PASS | candidate/resilience-v2 |
| Notification load | No abandoned work or invalid acceptance | 1,000 recipients, final queue counts zero, controls passed | PASS | candidate/notifications-1000-v2; strengthened held boundary separately verified in worker-fence-small-v3 |
| Browser bounded history/reconciliation | At most 300 ordered unique rows and usable composer | Both viewport samples passed eight pages/live insertion/input/no overflow | PASS | candidate/browser-v3; accessibility/scroll/caret scope remains limited |
| Current-source regressions | All relevant automated checks pass | 1,222 unit and 336 PostgreSQL tests; lint, all type checks and both production builds passed | PASS | final-current-*; final-messaging-db-v2/final-realtime-db-v2; candidate builds |
| Owned resource cleanup | No generated schema/service/volume remains active | Ten schemas removed, owned ports free, exact task container/volume gone, original four services and cached image preserved | PASS | final-teardown-v1; no database operation after stop |
| Short representative soak | 100 users / configured 10/s / 300 s | All 3,000 commits and latency/correctness gates PASS; strict completed rate 9.999692589/s | FAIL | candidate/soak-v1; unchanged strict rate gate |
| Long-run memory/connection stability | No sustained unbounded growth; full-hour capability | Five-minute observations recorded; full-hour/long worker soak not executed | NOT TESTED | Short bounded observations do not certify long-run stability |
| External notification delivery | Separately measured | Not contacted | NOT TESTED | All providers are fake |

## Regression verification and failures retained separately

The original clean baseline passed 1,083 unit tests and 335 PostgreSQL tests. The final current-source sweep passed **1,222 unit tests**, with zero failures, skips, cancellations or TODOs (native 33,107.1912 ms; command 33,459.3635 ms). Final lint, global TypeScript without emit/incremental output, messaging, realtime/server-test, realtime-client and performance type checks all passed. The complete current-production PostgreSQL assertions passed when serialized: **269 messaging plus 67 realtime**, with zero failures, skips, cancellations or TODOs. Both candidate production builds passed; subsequent changes were harness/tests/docs only, and no product rebuild or database repeat is implied. Exact argv, exit codes and durations, including failed attempts, are in the [command catalog](ts-rt-014-executed-commands.json).

The first final launcher incorrectly supplied `NODE_ENV=test` to ordinary `npm test`: 1,221 of 1,222 passed and the OAuth untrusted-origin assertion failed (200 instead of 403). Installed Better Auth 1.7.30 captures that mode at import and deliberately defaults to skipping origin checks in test mode. The launcher was corrected to the ordinary unset mode used by the passing baseline/CI application job, and all unchanged tests passed in a fresh child. No application authentication setting or assertion was weakened. Actual web/realtime load children always use production mode; the failed launcher attempt remains in the catalog.

The first parallel final database run exhausted the test container memory: cgroup counters recorded one OOM kill and PostgreSQL restarted after a backend received signal 9. The failed owned test process tree was verified and stopped; its logs were retained. Repeating the same assertions with one test file at a time passed all 336, without increasing memory or changing assertions/timeouts. This is a local test-runner resource failure, not a passed initial run or a demonstrated production restore drill.

The first database-backed MEDIUM seeding attempt timed out inserting 250 conversations? participants in the canonical access-generation trigger. Rollback-only diagnosis established that a 50-conversation batch passed with all original limits/constraints. The seeder now uses that bound. JIT comparison showed no material gain, so JIT was retained.

The first candidate smoke passed its traffic checks but failed provenance because installed Next.js promotes immutable route responses into a mutable server/route-cache directory. Diagnostics proved only cache additions. The manifest now excludes only that documented local cache namespace and still rejects changes to code, source and immutable app/pages build seeds. The corrected 100-user run verified provenance and cleanup.

The first large-history run used an unqualified ORDER BY on a text-cast sequence alias in the harness snapshot. A real owned-schema query reproduced boundary 9999 versus numeric maximum 10012; all rows remained present. Qualifying m.sequence corrected the harness. The application history query was already numeric. The corrected full 201-page run passed without weakening any ordering or membership check.

The original-build 100-user run also exposed a harness compatibility error: installed Next exits 143 after completed SIGTERM cleanup. The owned child now forwards the signal name and accepts that code only for an explicit, unforced web SIGTERM shutdown. Realtime still requires zero, and unexpected/forced nonzero exits remain failures.


The first notification smoke exposed a harness assumption: claiming one candidate can legitimately cancel an already-read item and return no lease. The bounded setup was corrected to continue past canonical cancellation work until an eligible abandoned lease was obtained. No application/store/permission assertion changed. Failed v1 artifacts and its generated schema were preserved separately; v2 used a fresh owned fixture.

The earlier TS-RT-013 guardian caret-continuity observation remains open and unexplained. Its exact draft text/focus were preserved, but selection changed once; instrumented replays and an unchanged full live rerun passed. This ticket must not conceal that observation or claim it was fixed without causal evidence.

## Production readiness decision: AMBER

A controlled small launch is reasonable only within a conservatively limited workload, with one realtime replica and the [operator gates](production-readiness.md) completed: actual variables/grants and probes, continuous alerts/owners, connection/resource budgets, backup policy and an isolated restore drill. The smoothest demonstrated baseline was 100 connections/600 commits over 60 seconds at 10 offered/s, with all latency and consistency checks passing; its strict completed-rate row still failed at 9.99920/s rather than 10/s. This is an observed local scope, not a guaranteed production service level.

The largest observed connection count was 1,000, including a passing 60-second idle exercise. All 1,000 remained connected in the 900-second target window, but that active run failed latency/rate and left final verification incomplete. At 500 active users/eight database CPUs, all 3,000 commits and latency objectives passed over 120 seconds, while the strict 25/s lower bound failed at 24.99027/s. The completely reconciled short burst reached 48.50856 completed/s including tail, with several failed latency objectives and no achieved 200/s burst. These facts do not qualify the requested target workload.

Only SMALL and MEDIUM fixtures were actually seeded; 100,000 users/100,000 conversations/one million messages, 5,000 connected users, cold-disk/LARGE plans, a full-hour soak, real provider delivery and actual Railway deployment/recovery remain **NOT TESTED**. Implemented configuration/generators are not execution evidence. The local two-instance durable WebSocket test passed, but process-local typing/presence and unverified routing require one realtime replica for the complete product. The exact target table and P0–P3 register remain release/scaling gates rather than being lowered to match the measurements.

## Outstanding issue register

No open P0 has been identified in the executed correctness/privacy scope. This does not certify unexecuted workloads or external deployment configuration.

| Severity | Issue | Impact | Recommendation |
| --- | --- | --- | --- |
| P1 | Target 1,000-user/50/s and 200/s burst objectives failed | Requested capacity and responsiveness are not demonstrated | Limit launch workload; profile and repeat the unchanged objectives on representative staging before increasing limits |
| P1 | Hot-recipient fan-in has measured lock contention | 99 authorised senders produced up to nine lock waiters and multi-second responses | Capture exact blocking chains and shorten evidenced critical sections while preserving ordered authority/recipient locks; increasing pool size alone risks a larger queue |
| P1 | Initial two-CPU profile misses 500-user throughput/latency objectives | Pool queues and slow responses despite correct persistence | Gate deployment on measured CPU, pool wait and workload; do not extrapolate the eight-CPU result into an untested Railway plan |
| P1 | LARGE 100,000-user / one-million-message fixture not executed | Registered-user ambition is unverified | Run the implemented LARGE profile on an explicitly authorised representative staging runner |
| P1 | Full typing/presence parity and routing across realtime replicas are unsupported | Durable two-instance signaling alone cannot certify complete horizontal scaling | Keep one realtime replica for the full product until shared activity and supported routing are tested |
| P1 | Legacy Railway Config as Code cutoff on 1 January 2027 | An existing service may stop reading the repository deployment settings | Authorised operator must reconcile actual service state and migrate before the cutoff |
| P1 | Live alerts, backup policy and restore drill are unverified | Production recovery and response cannot be established from source | Verify these operational gates before launch; keep provider lanes disabled until separately configured |
| P2 | Historical unrelated-draft caret observation remains unexplained | Selection continuity failed once without draft loss | Reproduce causally and fix the cause; do not relabel unchanged passing runs as a fix |
| P2 | Long-run worker soak, cold-disk/LARGE plans and real TCP stall behavior remain unverified | Short controlled checks do not establish those boundaries | Execute the documented staging and sustained-failure exercises before claiming them |
| P2 | Recovery journal dominates measured storage | Larger retention/WAL/maintenance costs remain unknown | Measure these costs before changing indexes or durable recovery guarantees |
| P2 | Full browser accessibility and continuity preservation were not re-exercised | The two viewport runs do not certify Tab traversal, announcements, anchoring or the open caret observation | Run the specific existing guardian/accessibility/scroll scenarios on representative browsers; retain their exact observation scope |
| P3 | GitHub-hosted CI workflows have not run in this ticket | Hosted-runner behavior is not established by local checks | Run normal verification and the manual isolated smoke after authorised publication/review |

Browser, worker, two-instance, session, short-soak and bounded resilience evidence above are separate from the failed active target. Full-hour/LARGE/provider boundaries remain untested.

### Target verification memory limit

The full target traffic window completed before the final verifier exceeded its fixed 512 MiB controller ceiling. It had accumulated every committed row plus global lookup/response/group maps, reaching 574,083,072 bytes. The independent guard stopped owned services; 896 subsequent unread comparisons were cancelled. The original report therefore keeps correctness NOT VERIFIED and completed throughput null. Zero unread assertion discrepancies is not proof of the cancelled comparisons. All process children still completed their expected cleanup, and code provenance verified.

The verifier now uses bounded 1,000-key batches, exact per-batch ID/sender/conversation checks and direct received-ID lookup, retaining only genuinely unseen identifiers for reconciliation. Pure tests exercised 50,000 keys in 50 batches and negative cases. Limits and failure assertions stay intact. The original 45,000-offer run was not repeated with this correction, so its peak-memory behavior at that scale remains unverified. A separate functional check passed for all final 1,000 accounts without rewriting the original failed target result: message count stayed 148,662, complete participant/preference fingerprints were unchanged, and all 1,000 sessions were signed out.

### Notification and frontend boundaries

The fresh 1,000-recipient worker fixture started with zero pending work. Credential/canonical enqueue preparation took 181.132 s; the mixed-failure processing phase took 69.029 s, including the held boundary and a real controlled 10-second provider timeout. Fresh default-policy owners then completed 1,957 logical batches in 67.931 s (28.80877/s). Scheduled windows advanced by 170,000 ms through the trusted test clock; this is not wall-clock notification scheduling or a sustained arrival-rate benchmark. Push made 998 encrypted/VAPID-verified requests: 995 accepted, one each 500/429/410. Email made 999 physical requests with 995 unique logical acceptances. No provider network calls occurred. One abandoned lease per lane recovered; six intents consolidated into one email batch; read, withdrawn and suspended controls had no acceptance. All six canonical pending/leased counts ended at zero. Worker in-memory queue-depth fields can lag the final canonical SQL snapshot.

The first 1,000-recipient attempt remains FAIL: its aggregate idle-transaction assertion could include another active owner. The corrected large run isolated the held boundary before restarting default owners. Final review then added a second held/quiescent fence after the transaction query to reject a hold ending during that await. Its pure regression and fresh SMALL live control passed. The large result predates that final fence; it establishes default-policy drainage/cancellation/lease recovery but does not independently prove the strengthened held-boundary interval.

Edge 159.0.4402.55 measured initial real-body DOM at 775.881 ms desktop and 618.442 ms narrow, with one live DOM insertion at 1,017.738/1,021.921 ms. These are two observations, not delivery p95 or a physical-device result. Both viewports loaded eight older pages with a peak of 300 unique ordered rows, observed WebSockets, and had zero unexpected request/page/external-origin errors. Programmatic focus plus one keystroke passed. Tab traversal, screen-reader announcements, scroll anchoring, caret preservation and browser-process CPU/RSS were not measured. Browser v1/v2 remain failed harness-readiness attempts: the application access fence can replace rows between a detached readiness wait and a later audit. The final harness audits the same copied nonempty snapshot without lengthening deadlines or retrying invalid snapshots until they pass.

The application resource maxima during that run were web RSS 639,676,416 bytes and realtime RSS 229,158,912 bytes; the database sampled at most 79% memory and 634.99% CPU, with 113 actual aggregate telemetry records. These do not turn the failed latency objectives or incomplete final verifier into a pass.

### Burst, fan-in and queue recovery

The bounded burst held 200 connections for 15 seconds and offered 3,000 sends. Its conservative free-conversation/sender-budget picker deferred 2,167 offers; it did not actually submit 200 incoming requests per second. All 833 submitted sends committed exactly once and were reconciled, with all 176 participant unread checks complete, zero HTTP errors, missing messages, invalid/unauthorised events or delivery timeouts. Observed acceptance was 50.86667/s inside the window and 48.50856/s including tail drainage. Neither establishes sustained 50/s or the requested 200/s burst. Send/list/history/unread/socket/read p95 were 1,571/1,286/1,260/1,312/1,311/2,313 ms. The database sampled 529.61% CPU, 82.84% memory, at most one lock waiter; the web pool had 80 waiting acquisitions and a 563.35 ms maximum acquisition wait.

Burst queue observation recorded 14 samples: 4,214 baseline outstanding raw rows, a peak of 5,135, growth 921, zero sampling errors and 316.897 ms total observation overhead. Email source intents and logical batches are distinct units. Controlled production workers subsequently drained the full retained fixture to zero in 22.248 s, completing 187 logical batches while advancing scheduling time by 894,023 ms. All 176 generated actor settings were restored through official APIs; no external provider was called.

The recipient case used 99 existing authorised tutor conversations feeding one adult account, with 100 connections and no fabricated permission or conversation. Of 1,200 offers, 156 were shed at the in-flight bound and 1,044 committed/reconciled exactly. All 100 unread comparisons passed, with no HTTP, privacy, duplicate, ordering or delivery errors. Measured completion was 16.24087/s including tail, below the configured 20/s. Send/list/history/unread/socket p95 were 5,119/3,722/4,004/3,771/4,027 ms. Samples showed up to nine lock waiters, 319.91% database CPU and 83–89 waiting web-pool acquisitions (maximum acquisition wait 1,312.37 ms). This supports a contention diagnosis; the samples do not identify the exact historical blocking chain. Existing member/conversation/recipient authority and commit-order locks are correctness boundaries, so this ticket does not remove or weaken them without causal proof and concurrency validation.

Its 60 queue samples started at zero, peaked at 1,143 raw rows, had no errors and cost 435.519 ms in total. Controlled recovery drained all lanes in 3.037 s/101 logical batches and restored the one recipient's notification preferences. The new verifier exercised two batches with a maximum of 1,000 keys/rows at once; this is live bounded verification evidence, not a repeat of the failed 43,515-message target verifier.

### Five-minute representative soak

The 100-user MEDIUM/eight-CPU soak held all connections for 300 seconds, accepted all 3,000 offered sends in-window, and verified every commit in three at-most-1,000-key batches plus all 86 participant unread comparisons. All discrepancy, privacy, unexpected HTTP, duplicate, reconnect and delivery-timeout counters were zero; all 5,064 timed HTTP requests completed without unexpected failure. Latencies p50/p95/p99 in ms were send 76/97/131, list 29/44/79, history 41/54/69, unread 28/39/55, socket 70/88/119, typing 9/15/30 and read propagation 103/127/127. Every latency gate passed. Including 9.2284 ms tail drainage yields 9.999692589 commits/s; the unchanged strict >=10/s gate therefore makes the overall run FAIL.

Passive queue observation retained 61 samples at five-second intervals plus the final boundary, with zero errors and 271.695 ms total overhead. Email pending source intents grew from zero to 609; no item was eligible yet at the final snapshot. Workers were disabled, so this is neither worker-recovery nor drainage evidence. Previous burst/recipient recovery is separate.

Database sessions peaked at 12 and ended at 10 in the last in-window sample, with no lock waiters. The dedicated listener stayed at one; the final sampled realtime state had 100 sockets/sessions/expiry entries, 100 typing/presence sources, 20 presence subscriptions, no dispatcher/permission backlog and two idle shared-pool clients. Thirty-six operational records were collected. Database sampled maxima were 81.43% of one CPU core and 59.55% of its 512 MiB limit.

Whole-process RSS maxima (including startup/authentication) were controller 456,437,760 bytes, web 356,954,112 and realtime 110,039,040. Final samples were 315,334,656/356,954,112/108,630,016 respectively; those are not a return-to-baseline proof or a long-term leak slope. There was no guard abort. All owned processes, timers/listeners and dataset lease completed expected teardown. A full-hour soak, real stalled TCP peers and worker-enabled long-run stability remain NOT TESTED.

## Final aggregation and cleanup

The strict aggregate retained all **25 actual workload reports**, including failed and partial attempts. It found one attempted 900-second/1,000-user target and **zero qualified full target runs**, with no attempted full-hour soak. Its maximum qualified steady count of 1,000 includes the idle-only run; its maximum successful complete/verified-run throughput is 9.999198964/s from the 100-user baseline whose throughput enforcement was disabled. That aggregation does not override any failed target row above. The faster 500-user/burst/soak observations have their failed strict overall dispositions preserved. Public aggregate evidence is `dist/performance/reports/ts-rt-014-final-v1/{results.json,results.md}`.

Guarded final cleanup passed: all **ten exact nonce-owned schemas** were removed after advisory/session checks, with zero remaining performance or other task-database clients. All owned web/realtime children had exited and ports 3100–3102 were free. The exact labelled disposable database container and its single known anonymous volume were automatically removed; port 64870 is free. The four original local containers retained their exact IDs, running state and pre-cleanup resource settings; the cached PostGIS image was preserved. The task cgroup OOM count remained **one**, unchanged from the earlier retained parallel-test failure. No unknown process was killed, no image/volume prune was used, and no database operation ran after the container stop. Evidence: `dist/ts-rt-014/final-teardown-v1.{before.json,result.json,command.json}`.

No Git commit/push, production deployment, Railway change, normal environment-file change or real provider delivery was performed. Generated private dataset handles and full local logs remain ignored; only sanitized command metadata and aggregate findings are part of the reviewable documentation.

Final static verification matched the executed source/build byte manifest to the last measured soak after all checks and cleanup. All 66 changed files are valid UTF-8 with no NUL/replacement characters or trailing whitespace; tracked `git diff --check` passed. Evidence: `dist/ts-rt-014/final-static-checks-v1.result.json`. The complete A–U review and file inventory are in the [ticket handover](../ts-rt-014-handover.md).
