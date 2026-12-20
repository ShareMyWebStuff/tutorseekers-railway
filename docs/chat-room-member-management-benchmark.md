# Member-management qualification benchmarks

These commands use only the existing guarded loopback disposable database named `tutorseekers_chat_test` through `CHAT_TEST_DATABASE_URL`. They reject production/Railway configuration, create nonce-owned schemas and leave normal constraints, allocation, membership, audit and notification guards enabled. No normal development database is reset. Choose a new ignored output path for each execution; existing reports are refused.

```text
npm run chat:benchmark:member-management -- --output dist/ts-chat-015d/new-member-latency.json
npm run chat:benchmark:member-management:sustained -- --output dist/ts-chat-015d/new-member-sustained.json
```

The sustained command optionally selects one cohort with `--participants 100`, `500` or `1000`; its default runs all three sequentially. Each primary window lasts 35 seconds with native timers, independently of setup/settling/cleanup. The latency command supports only `--output`; it always executes the full fixed matrix.

## Latency matrix

The [implementation](../benchmarks/chat-room-member-management.ts) uses real canonical repositories and PostgreSQL, five warmups then 100 measured operations in every one of sixteen cells at 25/100/250/500/1,000 memberships: 80 cells, 8,000 measured samples and 400 warmups. This is repository/transaction latency, including current authority and concurrency protection; it excludes HTTP middleware/rate-budget work, browser rendering and network transport.

| Scenario | p95 target |
| --- | ---: |
| First default 25-member page, continuation, display-name search, status and role filters | Below 200ms |
| Individual member detail, restriction inspection and posting-mute inspection | Below 150ms |
| Removal, restriction, ban and reinstatement transaction | Below 200ms |
| Applying, extending and revoking a posting mute | Below 200ms |
| Effective canonical posting-permission lookup | Below 150ms (explicit diagnostic target) |

Continuation uses a ten-row keyset page so even the 25-member cohort has a genuine second page. This does not change the application's default/max page size. Fixtures include active, left, removed, restricted, banned, temporary/indefinite posting-muted, independent restriction layers and independent mute layers. All source/profile/member rows are fictional and retain production guards.

Capacity remains subject to real policy: tutor rooms support at most 100 members. The 25/100 cohorts use genuine tutor-owned rooms; 250/500/1,000 use genuine platform rooms with the same eligible tutor legitimately serving as room moderator. Large-room layers use actual moderator/administrator authority, without an invented platform owner layer or increased product limit. Reports identify ownership and managing authority. Query-count bounds are compared within each authority context; cross-context timings do not isolate membership count as the sole variable.

Mutation preparation obtains fresh current opaque capabilities and unique request UUIDs outside the measured interval. Canonical reset actions also occur outside that operation's timing and are explicitly counted. Every measured mutation must produce a real non-idempotent change; final receipt totals and uniqueness independently cross-check every confirmed action, including resets/warmups. Repeated no-op transactions cannot qualify an action measurement.

Reports retain median/p95/p99/max, statement counts, explicit DML/affected rows, separate committed audit/receipt/layer totals, statement timing, CPU/memory/event-loop observations, sampled lock-wait evidence, representative actual `EXPLAIN (ANALYZE, BUFFERS)` plans and owned-resource cleanup. A sampled waiting statement's age is not represented as the exact lock-wait duration. No sampled waiter does not prove absence of shorter waits. Planner choices are reported without forcing an index.

### Verified latency measurements

The retained `perf-member-latency-2` execution on 20 December 2026 passed all 80 cells with five warmups and 100 measured samples per cell. The table reports p95 milliseconds, rounded to three decimal places. The first two columns use tutor/owner authority; the remaining columns use platform/moderator authority under the unchanged capacity policy described above.

| Scenario | 25 owner | 100 owner | 250 moderator | 500 moderator | 1,000 moderator |
| --- | ---: | ---: | ---: | ---: | ---: |
| First page | 21.054 | 24.835 | 33.015 | 31.157 | 55.044 |
| Subsequent page | 22.107 | 23.563 | 36.166 | 33.836 | 50.991 |
| Display-name search | 23.291 | 41.451 | 36.012 | 29.314 | 48.366 |
| Status filter | 21.959 | 23.558 | 27.476 | 27.798 | 36.542 |
| Role filter | 21.464 | 21.280 | 26.715 | 31.747 | 37.561 |
| Member detail | 21.222 | 23.885 | 21.191 | 19.086 | 16.390 |
| Restriction inspection | 37.072 | 42.024 | 58.105 | 47.073 | 37.177 |
| Posting inspection | 42.611 | 40.883 | 52.161 | 45.640 | 46.849 |
| Remove | 43.505 | 51.401 | 50.396 | 51.646 | 41.533 |
| Restrict | 52.070 | 54.739 | 49.238 | 44.035 | 35.161 |
| Ban | 45.480 | 74.543 | 50.949 | 49.991 | 38.088 |
| Reinstate | 58.358 | 59.304 | 61.474 | 59.001 | 41.640 |
| Mute | 45.655 | 40.516 | 37.644 | 41.074 | 32.466 |
| Extend | 44.558 | 43.632 | 38.268 | 45.393 | 33.376 |
| Revoke | 37.404 | 45.485 | 37.676 | 44.425 | 30.595 |
| Effective posting permission | 14.532 | 17.079 | 14.356 | 16.267 | 14.949 |

The largest cell p95 was 74.5431ms, below its 200ms target. Every scenario's statement count remained constant across populations within each authority context. First-page requests issued 15 statements at all five populations. The largest operation count was 41 statements for tutor/owner authority and 38 for platform/moderator authority; the largest explicit write count per measured operation was five. The matrix retained 13,500 measured explicit write statements/affected rows, 7,865 unique confirmed canonical actions including preparation/resets/warmups, and zero duplicate confirmed actions. Final committed totals were 15,228 audit rows and 7,865 operation receipts. Trigger effects remain separately represented by those committed totals.

The entire run, including seeding, warmups and canonical preparation/reset work, took 911.821 seconds. Controller CPU was 107.469 user plus 36.266 system seconds; database CPU was not measured. Startup, operation-boundary and final samples observed maximum RSS 238,870,528 bytes and heap 70,277,576 bytes across 8,402 samples. These samples do not establish a continuous or fixture-seeding memory peak. Event-loop p95/p99/maximum were 14.959/20.808/31.801ms. The 250ms lock observer recorded 3,564 samples with zero observed waiters, subject to the sampling limitation above. Two sanitized actual query plans were retained. Cleanup verified the owned schema absent, pool total/idle/waiting counts zero, lock-observer timers zero, observer closed and no cleanup failures.

## Sustained multi-room progress

The [sustained implementation](../benchmarks/chat-room-member-management-sustained.ts) combines actual PostgreSQL authority/session data, production room/typing/occupancy/unread/notification managers, canonical sends/read advancement/membership actions/mutes and native timers.

- **100 accounts:** actual ticket-authenticated Node Socket.IO clients; 100 busy-room connections, forty smaller-room peers and two additional devices produce 142 physical connections across 100 distinct accounts. These are not rendering browser sessions.
- **500/1,000 accounts:** explicitly simulated network adapters with the real production managers and real PostgreSQL authority/notification stores. They are not 500/1,000 physical WebSockets or browsers.
- Four smaller rooms each have fifty persisted memberships and ten monitored active peers from distinct source groups. Every continuously eligible monitored subscription must progress and renew occupancy authority during input.

The oracle validates strict frame schemas, current room/subscription scopes, duplicate typing display names, repeated positive typing frames, lease renewals, required unread updates and canonical changed operations. Each typing frame checks the preceding required lease deadline before replacing it, so a late renewal during an awaited database operation cannot erase a gap; main-loop and final checks also inspect the deadline. Continuously eligible recipients exclude busy-room accounts 4/5/6, including account 6's second device, whose removal/churn/reconnect admissions intentionally change. Muted account 2's two devices remain eligible recipients. Fairness counts use only frames delivered during continuous input; settling is measured separately.

A valid empty frame clears its preceding lease after the arrival check. During input, an empty frame after an eligible recipient has already observed positive activity is a separate hard failure: this fixture continuously supplies other sharing publishers and does not permit unexplained disappearance. A nonempty frame already expired on arrival is counted separately and cannot install another expired deadline or earn positive-activity progress. Expired preceding-lease observations, unexpected empty frames, expired incoming frames, distinct viewers lacking progress and the production manager's expired-source counter are different measurements. Natural expiry after input stops does not trigger the input-only disappearance assertion.

All seeded accounts share typing/presence and this workload does not seed blocking. Targeted security checks cover account 2's posting mute on both devices, account 4's removed admission and its notifications for messages committed during removal, exact database expiry before publishing restoration, denied sends and final state. Typing checks do not derive the exact hidden-participant set. Broader consent, blocking, participant-disclosure and authority privacy proofs remain in the permanent functional regression suites. These workload-specific safety, duplicate and operational-error checks continue through settling/teardown.

Normal connected targets are one second for membership/mute/unread updates and two seconds for reconnection; prior typing-scheduler thresholds remain unchanged. Mute and removal reconciliation start after the canonical mutation promise resolves, measuring mutation acknowledgement to the observed projection. They exclude submission/transaction time. Finite expiry reconciliation starts at the actual returned database deadline and checks the exact persisted deadline before restored publishing. Required unread delay starts before its associated send; transport reconnect includes the fresh admission. Synchronous injected group-clock timer/immediate callbacks are measured at simulated cohorts. The actual server does not inject that group clock, so those fields are null there; production typing/publisher diagnostics provide their own explicitly scoped timing. A value of zero from an uninstrumented callback path is never claimed as measured work. Outliers above 50ms must be explained separately from asynchronous SQL/HTTP durations.

Actual service restart and exact listener-backend termination/reconnection are permanent [integration tests](../tests/integration/chat-member-management-reliability.test.ts). Actual web process replacement and real rendering contexts are covered by [member browser scenario S](../tests/browser/chat-member-management-browser.test.ts), separately from the sustained adapter classifications.

### Verified sustained measurements

The retained `perf-member-sustained-100-3`, `perf-member-sustained-500-4` and `perf-member-sustained-1000-2` executions passed the final authority/acknowledgement/overload corrections and the explicit lease/disappearance oracle. Eligible counts below are subscriptions under the exclusions above. Each command used the unchanged 35-second input window and completed naturally.

| Cohort | Input, seconds | Eligible subscriptions progressed and renewed | Required unread during input | Separate settling, ms | Accepted/rejected typing |
| --- | ---: | ---: | ---: | ---: | ---: |
| 100 accounts / 142 actual sockets | 35.001 | 138/138 | 99/99 | 0.053 | 2,289/130 |
| 500 PG accounts / 542 simulated clients | 35.001 | 538/538 | 99/99 | 0.046 | 6,335/19 |
| 1,000 PG accounts / 1,042 simulated clients | 35.115 | 1,038/1,038 | 90/93 | 196.776 | 9,527/270 |

At 1,000 accounts, the final three unread contributions completed during the separately measured settling interval; every earlier required contribution arrived during input. All cohorts completed their final unread state and stayed below the one-second required-contribution bound. Busy-room eligible renewals were 98/98, 498/498 and 998/998; each of the four smaller rooms renewed all ten eligible subscriptions in every cohort. Distinct progress starvation, preceding lease-expiry observations, unexpected empty frames, expired incoming frames, duplicate/stale frames and the targeted safety/restoration counters were all zero. Production typing source-expiry counts were also zero, as a separate measurement.

| Maximum observed latency, ms | 100 actual | 500 simulated | 1,000 simulated |
| --- | ---: | ---: | ---: |
| Posting change acknowledgement to projection | 74.835 | 101.596 | 183.979 |
| Removal acknowledgement to withdrawal | 71.970 | 52.485 | 104.322 |
| Exact mute deadline to restoration | 149.759 | 131.316 | 222.419 |
| Fresh transport/admission reconnect | 155.257 | 131.686 | 255.441 |
| Required unread contribution | 357.224 | 409.486 | 658.837 |
| Production typing turn | 9.288 | 8.556 | 8.931 |
| Production notification turn | 8.265 | 1.566 | 2.085 |
| Injected group timer/immediate callback | Unavailable | 17.338 | 38.017 |

The 1,000-account injected callback maximum of 38.017ms exceeds the 20ms target. This scope includes occupancy/typing callbacks and simulated adapter observers; production typing's own maximum was 8.931ms. No instrumented callback exceeded 50ms. These scopes are kept separate, and the instrumentation does not attribute the larger callback to CPU or garbage collection.

Input event-loop p95/p99/maximum were 20.840/24.183/34.636ms at 100, 18.891/24.019/29.688ms at 500 and 31.375/41.878/60.260ms at 1,000 accounts. The broader monitor including seed/setup and manager cleanup observed maxima of 47.841/587.203/2,627.731ms respectively; its larger outside-input outliers have no demonstrated cause from this measurement. Sampled RSS/heap maxima were 330,051,584/181,810,520 bytes, 381,022,208/193,702,568 bytes and 404,561,920/207,598,352 bytes. Queue maxima remained bounded at 112/542/1,000 room jobs, 2/3/4 typing jobs and two notification jobs. All three executions verified zero remaining manager collections, pending acknowledgements, controller requests/interests, timers, notification/unread work, sockets/listeners, owned schemas and pool total/idle/waiting counts, with no cleanup failures.

## Environment, comparison and evidence

The qualification host is Windows/Node v24.10.0, Intel Xeon W-2135 with twelve logical CPUs. The owned PostgreSQL/PostGIS container is limited to two CPUs and 1GiB; actual server version/settings, controller CPU/RSS/heap and event-loop observations are retained in each report. These local samples do not establish production capacity or TS-CHAT-018 platform-wide stress/soak qualification.

The practical typing comparison uses the actual PR-base factory at `ea276ca26b706cb28677c487c5f041351f0e6fca` and its complete relative `realtime/src`/`shared` dependency snapshot, extracted read-only under ignored `dist/ts-chat-015d/pr-base`. No branch/checkout/dependency changes are needed. Source provenance and archive hashes are retained. The same supported finite 500-account workload uses one warmup and three measured executions before/after, sequentially on the same hardware; targeted existing native R19/R20 windows remain separate delivery evidence.

The retained `perf-typing-pr-base-500-1` and `perf-typing-current-500-1` executions both passed correctness and cleanup. Both used the `fully-active` 500-account scenario, identical harness hash, Windows x64/Node v24.10.0, Intel Xeon W-2135 at 3.70GHz, twelve logical CPUs and 68,376,317,952 bytes of reported host memory. Each ran one warmup followed by three measured iterations, sequentially without another heavy workload.

| Finite 500-account measurement | PR base | Current typing factory |
| --- | ---: | ---: |
| Median processing, ms | 7.6163 | 7.7824 |
| p95 processing, ms | 8.4666 | 8.2974 |
| Maximum synchronous turn, ms | 4.0721 | 3.6815 |
| Maximum event-loop delay, ms | 6.4123 | 5.8539 |

The observed median increased 2.18%; p95 and measured synchronous/event-loop maxima decreased. This small, three-sample finite comparison covers the typing factory and its actual PR-base dependency snapshot. Continuous delivery, multi-room fairness and member-management transaction qualification require their own measurements. All recorded remaining scheduler collections/timers were zero after cleanup, and ordinary typing database-operation counts were zero in both finite executions.

The unchanged existing unread benchmark, retained as `perf-unread-1`, also passed all eighteen summary cells and its explicit targets. The required fifty-room/500,000-message summary p95 was 171.6499ms against 200ms; read advancement p95 was 26.5409ms against 100ms. Incorrect counts and lost final updates were zero. Owned schemas/connections and the controller's requests, timers, deadline and interests were zero after cleanup.

Its separate native controller/database reconciliation scenario lasted 2.520 seconds: 83 of 100 required contributions arrived during input and seventeen during separate settling. Maximum observed contribution latency was 555.7408ms; the final contribution took 492.1046ms. This short existing scenario is retained as its own evidence and does not qualify the required 35-second multi-room member-management workload. It does not measure rendering browsers or network capacity.

The existing notification qualification (`perf-notifications-2`) completed 30.003 seconds of continuous input with 1,000 simulated accounts and 623 stable eligible viewers. All 124,433 required eligible deliveries arrived during input; zero were starved or deferred to settling. Continuous delivery p95/p99/maximum were 117.998/133.280/157.167ms; first-presentation maximum was 335.566ms. Eligibility failures, duplicate and incorrect deliveries were zero, and real preference/membership suppression and recovery assertions passed. Publisher maximum synchronous execution was 12.903ms. The corrected aggregation helper processes every sample without passing an unbounded argument list; the retained original failure and 300,000-sample RED/GREEN regression are described in the D handover. Publisher/client resources reached zero and the owned pools/schema were removed.

The existing moderation qualification (`perf-moderation-1`) passed all queue/detail/evidence/mutation/removed-density targets. At 100,000 messages the queue p95 was 86.521ms; canonical mutation p95 was 38.469ms with 22 statements per operation and zero duplicate committed actions. Its 30.048-second continuous scenario used 1,000 simulated recipients and 910 initially eligible viewers. It delivered 145,040 of 145,950 required contributions during input, with the final 910 arriving in 167.248ms of separate settling. Starved viewers, unauthorized/duplicate deliveries and publisher failures/recoveries were zero. Maximum continuously required delay was 458.271ms; privileged queue-hint delay was 196.546ms. Maximum synchronous publication was 7.850ms, per-recipient writes were zero, and all publisher jobs/cells/fences/timers and owned schemas/connections were zero after cleanup.

The four retained production-typing native-timer windows used one measured execution each, no warmups, round-robin activity, and deterministic seeds/configuration recorded with their reports. These controlled manager workloads are separate from authenticated sockets and rendering browsers.

| Native window | Input, seconds | Required viewers served | Required latency p95/p99, ms | Maximum required renewal delay, ms | Measured callback maximum, ms | Completed passes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| R19 sustained busy room | 36.011 | 1,000/1,000 | 67.580/73.195 | 90.770 | 17.428 | 732 |
| R20 exact original mixed reproduction | 9.007 | 1,000/1,000 | 58.054/66.563 | 79.023 | 9.124 | 190 |
| R20 sustained mixed activity | 36.005 | 1,000/1,000 | 62.928/83.157 | 282.987 | 24.024 | 759 |
| R20 mixed cross-room fairness | 36.013 | 1,125/1,125 | 59.958/66.227 | 80.970 | 19.429 | 2,270 |

All four windows recorded zero starved/never-served viewers, expired indicator gaps, invalid outbound frames, observer failures, ordinary typing database operations and abandoned publication passes. Remaining validity minima were 1,933/1,910/1,958/1,890ms respectively. All recorded scheduler, authority, input timer and oracle/collector resources were zero after cleanup. The three R20 transition models also recorded zero unsafe, duplicate or conservative-empty frames. Cross-room sizes were 1,000/10/25/40/50; each room served every required viewer, with smaller-room maximum required delays between 48.668ms and 58.275ms. The 36-second windows crossed an authority-renewal boundary; the nine-second original reproduction retains its shorter duration.

The sustained mixed callback peak of 24.024ms is labelled `typingImmediate` and exceeds the 20ms target; the manager lifetime maximum was 24.005ms. R19's measured-window maximum was 17.428ms, while its broader manager lifetime maximum was 20.984ms, including outside-window work. These are additional explicitly scoped target misses. No recorded synchronous peak exceeded 50ms. The thirteen retained selected performance commands passed their configured correctness, cleanup and hard latency assertions; the synchronous target limitations above remain part of the qualification result.

Current actual measurements, missed targets, failed attempts, exact commands, cleanup and final verdict are recorded in the [D handover](ts-chat-015d-handover.md). Large logs, distributions, screenshots, plans, source snapshots and temporary credentials remain ignored; no generated benchmark result or secret belongs in the commit. A failure remains a failure even if later correction/repetition succeeds.
