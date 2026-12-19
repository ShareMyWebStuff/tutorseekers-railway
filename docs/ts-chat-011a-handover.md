# TS-CHAT-011A - Typing performance, expiry correctness and regression verification

Reviewed/start commit: `9acc0fb7f3274986a11f145ef21bc6a76d06b1a9`. Existing branch: `feature/ts-chat-011-live-group-typing-indicators`. Existing PR: https://github.com/ShareMyWebStuff/tutorseekers-railway/pull/6. Main remained at `2206510f5fad3988e795aa0008c59c2c2e57c051`. This ticket corrects the existing feature; it creates no branch, PR or migration and authorizes no merge. Final commit, push and terminal CI identity are recorded in the delivery report and PR to avoid self-referencing commit metadata.

The resulting commit `d0f03f33ee894735e614b3772c1f23a0843ea428` is the starting baseline for [TS-CHAT-011B / CHAT-R19](ts-chat-011b-handover.md). The measurements below establish the 011A burst projection, expiry and private-browser results; draining between bursts did not establish progress during sustained staggered input. The 011B handover records that separate reproduction, scheduler correction and fresh validation. Historical results below are not presented as new 011B executions.

## Findings and correction

| Reference | Severity | Root cause | Correction | Regression evidence | Status |
|---|---|---|---|---|---|
| CHAT-R16 | High | Per-viewer source scans, account maps, full-population sorting/serialization and unbounded synchronous publication. | One shared room population, exact compact presentation state, indexed exclusions and generation-fenced bounded event-loop turns. | 8 new scheduler/index cases; 167 focused regressions; identical 112-case before/after manager matrix. 500-account median improved 99.687%; storage 99.727%; maximum measured corrected synchronous section 11.120ms. | Resolved; final release checks passed |
| CHAT-R17 | Medium | Latest permitted participant expiry kept shorter-lived names/counts valid after a lost correction. | Latest legitimate device expiry per account, then earliest permitted account expiry for the complete bounded frame; local expiry and atomic removal of obsolete announcement wording. | Real server/client Sarah-James-Claire failure; expanded original 19/30 passed and 11 failed; three further announcement cases failed before correction. Final 35 expiry cases and 81 combined client/React cases passed, including all 28 requested scenarios. | Resolved |
| CHAT-R18 | Low | Only the previously failing private-browser scenario had been rerun after the shared authentication fixture correction. | Inspected unchanged authentication/session/ownership cleanup and executed the complete unfiltered command. | npm run messaging:test:typing: 19 passed / 0 failed / 0 skipped, exit 0, 491.864s wall, natural process termination and owned-service teardown. | Verified |

## Shared population and bounded state

The reviewed implementation first validates O(S) active sources, then each of V viewers independently scans S sources, deduplicates accounts, normalizes labels, sorts up to A accounts and serializes that complete permitted population. Its ordinary worst-case publication cost is O(S + V * (S + A log A)), with O(V * A) retained projection content. The three-name UI limit did not bound that internal work or storage.

The real room typing manager validates current sources once per room calculation, deduplicates accounts, normalizes approved labels once per account and establishes shared label/deadline order. Ordinary viewers query indexed bilateral exclusions, select at most three labels and derive the authorized count and first permitted account deadline. A viewer without exclusions inspects only bounded prefixes. Complete participant populations are neither sorted nor serialized per viewer. The exact retained presentation fingerprint contains bounded displayed names, authorized remainder and applicable deadline; own publication permission and pinned viewer expiry remain separate. No hash collision assumption is needed.

Recovery watermarks preserve the rule that restored authority does not replay older composing activity. An exceptional room calculation sorts source activity and viewer floors once, sweeps eligible sources in descending order and updates one shared count/minimum tree in approved-name order. An account's deadline uses only its sources admitted by that viewer floor. Older pre-recovery devices cannot extend a freshly admitted short-lived device. The tree masks only self and indexed blocked accounts for a presentation query, then restores them.

Let S be current activity sources, A distinct active accounts, V live viewer subscriptions and E the sum of cached exclusion-list entries visited across those subscriptions. Ordinary unblocked work is O(S + A log A + V). With blocks it is O(S + A log A + V + E). One subscription per account makes E at most twice the indexed block-pair count; independent devices may repeat the same exclusions. Recovery work is O(S log S + A log A + V log V + S log A + (V + E) log A). Let C be the cached candidate-account population, which may include inactive typists and is bounded by the canonical 1,000-account limit (2,000 source/grant candidates). E can reach O(V * C); in a fully active room C = A, giving O(V * A). The exceptional tree path adds a logarithmic factor. Inactive cached exclusions are visited too; this is not a claim of constant-time dense filtering. Snapshot indexing additionally costs O(members + grants + block rows). Shared calculation storage is O(S + A + V + block rows), with bounded presentation state per viewer and at most four active calculations. The retained canonical authority cache additionally holds O(C + G + block rows), where G is cached grants; cached members/grants can include inactive or recently departed sources. These bounds include honest blocked/multi-device worst cases rather than claiming O(B) for repeated subscription exclusions.

## Event-loop ownership and authority fences

One room work owner coalesces changes, keeps at most one current replacement per canonical room and admits at most four room jobs. A round-robin pump executes at most 512 generator units, checking an eight-millisecond budget every 32 units, then yields through one native setImmediate continuation. These are scheduling budgets, not hardware timing guarantees. Member/grant/block snapshot indexing uses this same owner. The expiry queue removes at most 500 due contributions per callback, enqueues all affected rooms and invokes one pump; it does not synchronously pump each room. Expiry replacements bypass the normal 40ms dirty coalescer.

Work/cache identity is checked before each generator step, including after a reentrant emit. Current source, subscription, admission, session, reading/posting permission and viewer deadline are checked before publication. Source changes and security invalidations supersede obsolete jobs; the room manager also signals ordinary policy metadata replacements without another lookup. User/session tombstones prevent a partly indexed snapshot from reintroducing invalidated grants. Reaching a validated source/cache deadline abandons and recomputes the calculation. No asynchronous result can mint extra authority from an old cache.

The existing canonical limits remain: 20,000 global source slots, 2,000 authority candidates and 20,000 block rows per snapshot. An O(1) room/account source count now enforces the existing 1,000-account wire bound without truncating a supposedly complete count; additional legitimate devices for an admitted account remain allowed. Work is coalesced by room under the canonical room-subscription bound. Two shared timeout handles and one continuation cover this manager; there is no participant timer or keystroke queue.

## Combined expiry and client safety

For each permitted account, the latest deadline among its currently valid, post-floor device sources preserves that account while any legitimate contribution remains. The combined frame then uses the earliest deadline across every account contributing to the names or aggregate, further capped by viewer session, room, grant and policy freshness. Hidden, blocked, self and non-sharing sources do not affect names, count, revision, deadline or event emission. Pinned viewer leases prevent an unrelated policy refresh from opportunistically renewing unchanged visible information.

Sarah/James/Claire was reproduced before correction using the actual manager and client: the server removed Sarah at her session boundary while Claire retained both names after the correction was dropped. The corrected frame expires at Sarah's deadline. Claire clears names and screen-reader wording locally even when correction is lost, delayed or out of order; a fresh authorized frame can then display James. Aggregate counts include unnamed participants in this first-deadline rule. A valid second Sarah device preserves her account; her final source cannot outlive its own bounds.

Final review also reproduced a healthy-correction accessibility gap: a newer authorized frame could replace the visual names and cancel the previous expiry timer while obsolete live-region text still named the removed participant. Three real server/client cases cover the Sarah session boundary, typing-consent withdrawal and bilateral blocking. All three failed before the client correction and passed afterward. The controller now clears the previous announcement atomically with changed visual wording, cancels its timer and retains the original pending coalescing deadline for its replacement. The existing 250ms coalescing and one-second pacing remain; equal-wording refreshes remain silent. The old client test expectation that retained obsolete names is strengthened, with all timing assertions preserved.

The strict version-1 room typing contract is unchanged. The small group-client announcement correction uses the same bounded timers and existing expiry/order guards. Duplicate/older revisions cannot extend expiry; unseen delayed frames past validUntil are rejected. Account/scope switching, confirmed revocation, hidden context, disconnect and disposal fence late input and remove timers/announcements. Existing three-second refresh, four-second idle, eight-second server activity and ten-second maximum client safety timings remain. No additional visibility packet, occupancy renewal, HTTP request, socket or polling mechanism is introduced.

## Regression evidence

The original independent reproduction recorded 0 passed / 1 failed. The expanded pre-fix 30-case suite recorded 19 passed / 11 failed. After the server correction, all 32 then-existing expiry cases passed. Three additional announcement cases each failed before the client correction. The final expiry suite has 35 cases, covering all 28 requested scenarios and further floor, hidden-renewal and announcement checks; those 35 execute within the complete 81-case expiry/client/React command. No separate standalone 35-case execution is claimed. These are different suite sizes at successive review stages, not a claim that the original execution contained 35 cases. Exact before/after counts and commands appear below.

CHAT-R11 navigation, R12 hidden metadata, R13 fixed occupancy renewal, R14 independent visibility recovery and R15 workload/shutdown ownership remain covered by the retained focused, integration and browser suites. No assertion was removed, timeout raised, test skipped, automatic scenario retry added or process.exit used. Group browser settling now observes active as well as pending typing work; final shutdown checks every new index/continuation counter.

The complete private typing command runs without a name filter. Its shared authentication fixture still requires the actual destination, trusted uncached session identity, visible authenticated interface and Dashboard readiness. It retains owned nonce schemas, fictional account isolation and independent browser/realtime/web/database cleanup. No corrective private browser fixture or private client production change was needed. The first complete unit execution exposed an existing recovery test whose uncontrolled random integrity deadline could overlap its fake-clock authentication assertion. An identical reviewed-commit fixture reproduced that failure under forced low randomness. Injecting deterministic randomness into that one unit fixture preserves every assertion and time advance; production recovery code is unchanged. Both the controlled reproduction and complete 21-case file then passed, followed by the fresh complete unit result below.

## Fresh validation commands

These commands were executed for this corrective ticket. Counts overlap focused suites and repeated browser executions; they are not summed into unique coverage. For lint/types/builds, test counts are not applicable. Durations in this table are captured command wall time.

| Command | Passed | Failed | Skipped | Exit | Duration | Scope |
|---|---|---|---|---|---|---|
| `npm test -- --test-concurrency=2` | 2182 | 0 | 0 | 0 | 82.660s wall | Fresh execution after final announcement correction |
| `npm run lint` | n/a | n/a | n/a | 0 | 65.899s wall | Fresh execution after final announcement correction |
| `npm run messaging:typecheck` | n/a | n/a | n/a | 0 | 19.140s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run chat:typecheck` | n/a | n/a | n/a | 0 | 33.716s wall | Fresh execution after final announcement correction |
| `npm run realtime:typecheck` | n/a | n/a | n/a | 0 | 16.389s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run realtime:client:typecheck` | n/a | n/a | n/a | 0 | 24.966s wall | Fresh execution after final announcement correction |
| `npm run perf:typecheck` | n/a | n/a | n/a | 0 | 11.507s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run messaging:typecheck` | n/a | n/a | n/a | 0 | 9.377s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run build` | n/a | n/a | n/a | 0 | 12.298s wall | Fresh execution after final announcement correction |
| `npm run realtime:build` | n/a | n/a | n/a | 0 | 3.739s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run chat:test:db` | 347 | 0 | 0 | 0 | 122.441s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run realtime:test:db` | 98 | 0 | 0 | 0 | 38.572s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run messaging:test:db` | 269 | 0 | 0 | 0 | 186.978s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run chat:test:live` | 12 | 0 | 0 | 0 | 64.779s wall | Fresh execution after final announcement correction |
| `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 51.763s wall | Fresh execution after final announcement correction |
| `npm run messaging:test:typing` | 19 | 0 | 0 | 0 | 491.864s wall | Retained unchanged server/private dependency result from this ticket |
| `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 114.786s wall | Fresh group browser run 1 |
| `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 98.036s wall | Fresh group browser run 2 |
| `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 111.369s wall | Fresh group browser run 3 |
| `node dist/ts-chat-011a/verify-release.cjs` | n/a | n/a | n/a | 0 | 0.145s wall | Fresh execution after final announcement correction |
| `node dist/ts-chat-011a/cleanup.cjs` | n/a | n/a | n/a | 0 | 3.276s tool wall | Guarded cleanup; root operator supplied the captured tool duration |

### Three consecutive fresh group-browser executions

Each unfiltered execution creates fresh fictional accounts, an owned nonce schema, browser contexts and realtime instances. The verification driver checks identical source/test/config hashes before every stage. The final sequence has no source or assertion changes between runs and no test-level retry. Ten functional child scenarios plus their parent produce eleven reported Node tests per run. Every run includes all 3/10/25/50-account cohorts and successful natural process/service teardown.

| Run | Passed | Failed | Skipped | Exit | Wall time | Realtime closes, restart / final |
|---|---|---|---|---|---|---|
| 1 | 11 | 0 | 0 | 0 | 114.786s | 7.900ms / 3.880ms |
| 2 | 11 | 0 | 0 | 0 | 98.036s | 8.070ms / 3.760ms |
| 3 | 11 | 0 | 0 | 0 | 111.369s | 8.170ms / 3.620ms |

### Real browser workload observations

Three rendering browsers are supplemented by 0/7/22/47 actual authenticated Socket.IO clients. All cohorts retain fifty durable members. Genuine browser edits follow the existing work cadence and normal three-second typing refresh; the fifty-account cohort crosses a real fixed occupancy renewal. These are controlled observations rather than fifty rendering browsers or a production capacity claim.

| Run | Accounts | Typists | Workload ms | Incoming | Accepted | Rejected | Outgoing | Coalesced | Heap / RSS delta bytes | Normal occupancy / room policy queries |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 3 | 3 | 9228.740 | 12 | 12 | 0 | 12 | 11 | -30,352,456 / -13,000,704 | 1 / 0 |
| 1 | 10 | 10 | 9238.250 | 52 | 41 | 11 | 40 | 37 | -7,513,848 / -62,197,760 | 0 / 0 |
| 1 | 25 | 25 | 9351.110 | 112 | 101 | 11 | 125 | 121 | -4,190,504 / 7,163,904 | 1 / 0 |
| 1 | 50 | 50 | 26044.650 | 512 | 500 | 12 | 500 | 540 | 11,534,456 / 13,721,600 | 1 / 0 |
| 2 | 3 | 3 | 9246.000 | 12 | 12 | 0 | 12 | 8 | -3,100,432 / -1,142,784 | 0 / 0 |
| 2 | 10 | 10 | 9201.970 | 52 | 41 | 11 | 40 | 37 | -13,396,360 / -32,935,936 | 0 / 0 |
| 2 | 25 | 25 | 9286.400 | 112 | 101 | 11 | 100 | 97 | -2,245,136 / 9,277,440 | 0 / 0 |
| 2 | 50 | 50 | 9411.530 | 212 | 201 | 11 | 250 | 246 | 6,009,968 / 7,606,272 | 1 / 0 |
| 3 | 3 | 3 | 9189.350 | 12 | 12 | 0 | 12 | 11 | -24,814,480 / -63,066,112 | 1 / 0 |
| 3 | 10 | 10 | 9181.780 | 52 | 41 | 11 | 40 | 37 | 1,533,824 / 2,789,376 | 0 / 0 |
| 3 | 25 | 25 | 9243.340 | 112 | 101 | 11 | 100 | 122 | 5,220,768 / 1,585,152 | 1 / 0 |
| 3 | 50 | 50 | 21736.600 | 412 | 401 | 11 | 400 | 443 | 11,666,728 / 7,340,032 | 1 / 0 |

Healthy typing-only windows assert zero persistent typing writes, observed room PostgreSQL notifications, extra history/participant requests, additional browser sockets, duplicate participants and draft/hidden disclosure. Full durable row fingerprints (including xmin) and private messaging state are independently compared. Literal zero disclosure/write fields are assertion outcomes, not separate counters. Ordinary fixed authority queries are recorded separately. Heap/RSS deltas include the runner and embedded realtime process, exclude Next/browser processes and include allocation/GC noise.

### Focused and development command ledger

Earlier failures and focused runs are retained below. A successful later command does not turn an earlier failure into a pass. Benchmark counts are scenario-size records, not Node test counts; every complete matrix also retains 112 warmups and 336 measured samples. A parser-only failure is distinguished from the child test assertions and its recorded or unrecorded exit. Two exploratory realtime typechecks and one development chat typecheck did not capture exact wall time; the fresh canonical runs above provide captured durations.

| Command | Kind | Passed | Failed | Skipped | Exit | Duration / scope | Phase or qualification |
|---|---|---|---|---|---|---|---|
| `node --import tsx --test tests/realtime-room-typing.test.ts tests/realtime-room-typing-authority.test.ts tests/chat-typing-expiry-regression.test.ts` | node-tests | 85 | 0 | 0 | 0 | 0.922s wall | candidate before final small scheduler cleanup |
| `node --import tsx --test tests/realtime-room-typing-scheduling.test.ts` | node-tests | 8 | 0 | 0 | 0 | 0.785s wall | final candidate |
| `node --import tsx --test tests/realtime-room-typing.test.ts tests/realtime-room-typing-authority.test.ts tests/realtime-room-typing-scheduling.test.ts tests/chat-typing-expiry-regression.test.ts tests/realtime-room-occupancy.test.ts tests/realtime-room-occupancy-privacy.test.ts tests/realtime-room-visibility.test.ts tests/realtime-room-messaging.test.ts` | node-tests | 167 | 0 | 0 | 0 | 4.533s wall | final candidate; concurrent typecheck/lint |
| `npm exec -- eslint realtime/src/messaging/room-typing.ts realtime/src/messaging/room-typing-population.ts realtime/src/messaging/room-manager.ts tests/realtime-room-typing-scheduling.test.ts` | lint | n/a | n/a | n/a | 0 | 9.870s wall | final candidate |
| `npm run realtime:typecheck` | typecheck | n/a | n/a | n/a | 0 | not captured | Exploratory candidate typecheck, execution 1 of 2; The ledger explicitly records two separate successful invocations but does not preserve their separate timestamps or durations. Both are retained as executions, not deduplicated.; Both exploratory executions completed successfully; exact process duration was not captured across yielded PTY polling. Root final verification will record authoritative exact command duration. |
| `npm run realtime:typecheck` | typecheck | n/a | n/a | n/a | 0 | not captured | Exploratory candidate typecheck, execution 2 of 2; The ledger explicitly records two separate successful invocations but does not preserve their separate timestamps or durations. Both are retained as executions, not deduplicated.; Both exploratory executions completed successfully; exact process duration was not captured across yielded PTY polling. Root final verification will record authoritative exact command duration. |
| `git diff --check` | git-diff-check | n/a | n/a | n/a | 0 | 0.218s wall | Candidate validation |
| `node --import tsx --test tests/chat-typing-expiry-regression.test.ts` | node-tests | 0 | 1 | 0 | 1 | 0.432s runner; wall not captured | before-independent-reproduction |
| `node --import tsx --test tests/chat-typing-expiry-regression.test.ts` | node-tests | 19 | 11 | 0 | 1 | 0.507s runner; wall not captured | before-expanded-regressions |
| `node --import tsx --test --test-reporter=tap tests/chat-typing-expiry-regression.test.ts` | node-tests | 32 | 0 | 0 | 0 | 0.464s wall | after-corrected-manager-final-resource-assertions |
| `node --import tsx --test tests/chat-typing-expiry-regression.test.ts tests/chat-typing-client.test.ts tests/chat-typing-ui-react.test.ts` | node-tests | 78 | 0 | 0 | 0 | 6.662s wall | Candidate development validation; Original expiry agent supplied the previously uncaptured tool wall duration from existing execution provenance; no additional validation was run. |
| `node --import tsx --test tests/chat-typing-expiry-regression.test.ts` | node-tests | 32 | 0 | 0 | 0 | 0.597s runner; wall not captured | Candidate development validation |
| `npm run chat:typecheck` | typecheck | n/a | n/a | n/a | 0 | not captured | Candidate development validation; Successful development invocation; duration was not captured. Root records final full validation separately. |
| `npm exec -- eslint tests/chat-typing-expiry-regression.test.ts` | lint | n/a | n/a | n/a | 0 | 6.264s wall | Candidate development validation |
| `node --import tsx --test tests/chat-typing-expiry-regression.test.ts` | node-tests | 32 | 0 | 0 | n/a | 0.467s runner; wall not captured | Candidate final resource assertions, result postprocessor failure; Counts and runner duration recovered from the complete final summary in expiry-after-final.log. The child numeric exit was not persisted. Do not substitute postprocessor exit 1 for child exit. Original agent confirmed exact child argv without executing additional validation. |
| `null` | instrumentation | n/a | n/a | n/a | 1 | 0.731s wall | Result postprocessing after the additional focused expiry execution; PowerShell stdin encoding converted a non-ASCII regex marker into an invalid regex after the child tests completed. This affected only result postprocessing; the successful child log was preserved as expiry-after-final.log. Replaced the marker with ASCII TAP matching and reran the exact focused suite.; Original agent retained tool wall 0.7311913 seconds and confirmed the outer shell shape was a PowerShell here-string JavaScript program piped to node. Full script text was not retained as a command artifact.; The Windows stdin conversion changed the regex marker in output.match(new RegExp('(?:#\|?) '+key+' ([\\d.]+)')) to (?:#\|?), causing SyntaxError: nothing to repeat after the successful child log was written. |
| `node --import tsx --test --test-reporter=tap tests/messaging-recovery-controller.test.ts` | node-tests | 21 | 0 | 0 | 0 | 0.376s runner; wall not captured | Investigation of original complete-unit-suite failure; The agent ledger records no wall duration, retained log path, or cancelled count for this invocation. Cancelled remains null. |
| `node --import tsx --import ./dist/ts-chat-011a/recovery-force-low-random.mjs --test --test-reporter=tap --test-name-pattern="^401 clears" tests/messaging-recovery-controller.test.ts` | node-tests | 0 | 1 | 0 | 1 | 0.336s wall | Controlled reproduction before fixture correction |
| `node --import tsx --import ./dist/ts-chat-011a/recovery-force-low-random.mjs --test --test-reporter=tap --test-name-pattern="^401 clears" tests/messaging-recovery-controller.test.ts` | node-tests | 1 | 0 | 0 | 0 | 0.829s wall | After deterministic recovery fixture correction |
| `node --import tsx --test --test-reporter=tap tests/messaging-recovery-controller.test.ts` | node-tests | 21 | 0 | 0 | 0 | 0.660s wall | After deterministic recovery fixture correction |
| `node node_modules/eslint/bin/eslint.js tests/messaging-recovery-controller.test.ts` | lint | n/a | n/a | n/a | 0 | 4.266s wall | After deterministic recovery fixture correction |
| `node --expose-gc --import tsx benchmarks/chat-room-typing.ts --module dist/ts-chat-011a/baseline/realtime/src/messaging/room-typing.ts --sizes 50,500 --iterations 3 --warmup 1 --label reviewed-before-change --output dist/ts-chat-011a/baseline-quick.json` | benchmark-scenario-records | 2 | 0 | n/a | 0 | 9.864s wall | Benchmark baseline-quick.json; Executed before production edits. Initial public benchmark source is also retained at baseline/benchmark-quick.ts.; Scenario records are benchmark assertions per configured scenario/size; each contains measured samples and warmups. Node test counts are not applicable. |
| `npm run perf:chat-typing -- --module dist/ts-chat-011a/baseline/realtime/src/messaging/room-typing.ts --sizes 3,10 --iterations 2 --warmup 1 --label baseline-matrix-smoke --output dist/ts-chat-011a/baseline-matrix-smoke.json` | benchmark-scenario-records | 26 | 2 | n/a | 1 | 1.892s wall | Benchmark baseline-matrix-smoke.json; Both failures are intermediate stale frames after synchronous security revocation in the reviewed manager. Every cleanup passed.; Scenario records are benchmark assertions per configured scenario/size; each contains measured samples and warmups. Node test counts are not applicable. |
| `npm run perf:chat-typing -- --sizes 3,10 --iterations 2 --warmup 1 --label candidate-matrix-smoke --output dist/ts-chat-011a/candidate-matrix-smoke.json` | benchmark-scenario-records | 28 | 0 | n/a | 0 | 2.650s wall | Benchmark candidate-matrix-smoke.json; Scenario records are benchmark assertions per configured scenario/size; each contains measured samples and warmups. Node test counts are not applicable. |
| `npm run perf:chat-typing -- --sizes 50,500 --scenarios fully-active --iterations 3 --warmup 1 --label candidate-quick --output dist/ts-chat-011a/candidate-quick.json` | benchmark-scenario-records | 2 | 0 | n/a | 0 | 1.634s wall | Benchmark candidate-quick.json; Developmental performance under concurrent private browser execution; not substituted for the final quiet comparison.; Scenario records are benchmark assertions per configured scenario/size; each contains measured samples and warmups. Node test counts are not applicable. |
| `npm run perf:typecheck` | typecheck | n/a | n/a | n/a | 1 | 7.513s wall | Benchmark harness development validation; TS7034/TS7005: records array needed an explicit BenchmarkRecord[] type. Corrected and rerun. |
| `npm exec -- eslint benchmarks/chat-room-typing.ts` | lint | n/a | n/a | n/a | 1 | 7.497s wall | Benchmark harness development validation; @next/next/no-assign-module-variable: renamed the local module namespace to loadedModule. Corrected and rerun. |
| `npm run perf:typecheck` | typecheck | n/a | n/a | n/a | 0 | 8.162s wall | Benchmark harness development validation |
| `npm exec -- eslint benchmarks/chat-room-typing.ts` | lint | n/a | n/a | n/a | 0 | 8.112s wall | Benchmark harness development validation |
| `npm run perf:chat-typing -- --sizes 3 --iterations 2 --warmup 1 --label final-harness-smoke --output dist/ts-chat-011a/final-harness-smoke.json` | benchmark-scenario-records | 14 | 0 | n/a | 0 | 1.365s wall | Benchmark final-harness-smoke.json; Scenario records are benchmark assertions per configured scenario/size; each contains measured samples and warmups. Node test counts are not applicable. |
| `npm run perf:typecheck` | typecheck | n/a | n/a | n/a | 0 | 5.841s wall | Benchmark harness development validation |
| `npm exec -- eslint benchmarks/chat-room-typing.ts` | lint | n/a | n/a | n/a | 0 | 5.897s wall | Benchmark harness development validation; Unused Manager type alias after removing diagnostic scans from measured queue draining. Removed the alias and reran. |
| `npm exec -- eslint benchmarks/chat-room-typing.ts` | lint | n/a | n/a | n/a | 0 | 5.070s wall | Benchmark harness development validation |
| `git -c safe.directory=D:/projects/railway/tutorseekers-railway -c core.safecrlf=false diff --check -- benchmarks/chat-room-typing.ts package.json tsconfig.performance.json` | git-diff-check | n/a | n/a | n/a | 0 | 0.131s wall | Benchmark harness development validation |
| `node --expose-gc --import tsx benchmarks/chat-room-typing.ts --module dist/ts-chat-011a/baseline/realtime/src/messaging/room-typing.ts --sizes 3,10,25,50,100,250,500,1000 --iterations 3 --warmup 1 --label reviewed-baseline-complete --output dist/ts-chat-011a/before-final-matrix.json` | benchmark-scenario-records | 104 | 8 | 0 | 1 | 906.517s wall | Benchmark before-final-matrix.json; All eight failures are the retained reentrant security-revocation reproduction in the reviewed manager. All other records and all cleanup passed.; Scenario records are benchmark assertions per configured scenario/size; each contains measured samples and warmups. Node test counts are not applicable. |
| `node --expose-gc --import tsx benchmarks/chat-room-typing.ts --module realtime/src/messaging/room-typing.ts --sizes 3,10,25,50,100,250,500,1000 --iterations 3 --warmup 1 --label corrected-complete --output dist/ts-chat-011a/after-final-matrix.json` | benchmark-scenario-records | 112 | 0 | 0 | 0 | 11.594s wall | Benchmark after-final-matrix.json; Complete final identical-harness matrix, eight sizes and fourteen scenarios; no failures or skips.; Scenario records are benchmark assertions per configured scenario/size; each contains measured samples and warmups. Node test counts are not applicable. |
| `npm run chat:typecheck` | typecheck | n/a | n/a | n/a | 0 | 20.440s wall | Earlier corrective-ticket execution, before the final announcement correction |
| `npm run lint` | lint | n/a | n/a | n/a | 0 | 35.783s wall | Earlier corrective-ticket execution, before the final announcement correction |
| `npm run realtime:client:typecheck` | typecheck | n/a | n/a | n/a | 0 | 16.754s wall | Earlier corrective-ticket execution, before the final announcement correction |
| `npm test -- --test-concurrency=2` | node-tests | 2179 | 0 | 0 | 0 | 70.703s wall | Earlier corrective-ticket execution, before the final announcement correction |
| `npm test -- --test-concurrency=2` | node-tests | 2178 | 1 | 0 | 1 | 72.581s wall | Earlier corrective-ticket execution, before the final announcement correction |
| `npm run build` | build | n/a | n/a | n/a | 0 | 12.802s wall | Earlier corrective-ticket execution, before the final announcement correction |
| `node --import tsx --test --test-reporter=tap --test-name-pattern="^R17 (a healthy server correction\|typing consent withdrawal\|bilateral block withdrawal)" tests/chat-typing-expiry-regression.test.ts` | node-tests | 0 | 3 | 0 | 1 | 0.490s wall | Before accessible-announcement correction; Three actual server/client announcement cases failed before the correction. Child exit 1 is retained as the expected reproduction; the evidence wrapper asserted that expected failure and exited 0. |
| `node --import tsx --test --test-reporter=tap --test-name-pattern="^R17 (a healthy server correction\|typing consent withdrawal\|bilateral block withdrawal)" tests/chat-typing-expiry-regression.test.ts` | node-tests | 3 | 0 | 0 | 0 | 0.454s wall | After accessible-announcement correction; filtered three new regressions |
| `node --import tsx --test --test-reporter=tap tests/chat-typing-expiry-regression.test.ts tests/chat-typing-client.test.ts tests/chat-typing-ui-react.test.ts` | node-tests | 81 | 0 | 0 | 0 | 3.922s wall | After accessible-announcement correction; combined expiry/client/React suites; The expanded expiry regression file contains 35 cases, included within these 81 tests. No separate 35-only command was executed at this stage. Existing lost-update expiry cases remain included. |
| `node node_modules/eslint/bin/eslint.js src/components/chat-messages/room-typing-controller.ts tests/chat-typing-expiry-regression.test.ts tests/chat-typing-client.test.ts` | lint | n/a | n/a | n/a | 0 | 4.082s wall | After accessible-announcement correction; changed-file lint |
| `npm run chat:test:live` | node-tests | 12 | 0 | 0 | 0 | 65.182s wall | Earlier corrective-ticket execution; retained separately from final source checks |

The first complete unit execution was 2178 passed / 1 failed / 0 skipped, exit 1, 72.581s wall. Its recovery fixture failure was reproduced on byte-identical reviewed source after line-ending normalization and fixed with deterministic injected randomness. The complete final unit command above is a new execution. A Windows evidence-helper regular-expression marker was also converted by PowerShell stdin encoding; ASCII matching restored postprocessing without changing or inventing child test results. A premature invocation of the not-yet-created checks helper ran no lint/type child command; actual later lint/type records above are authoritative.

The second verification driver stopped at its frozen-source hash guard after the final announcement review changed client/test files. This was a protective abort before occupancy execution, not a failed or skipped occupancy test. Its earlier live-room result and unchanged server/database results remain historical evidence. A fresh third driver reran the affected complete unit, lint, chat/client types and web build before fresh live/occupancy checks and the final consecutive group sequence.


## Before-and-after performance

| Room size | Active typists | Original median ms | Corrected median ms | Improvement | Original retained bytes | Corrected retained bytes | Maximum event-loop delay ms | Authorized result correctness | Cleanup |
|---|---|---|---|---|---|---|---|---|---|
| 3 | 3 | 0.269 | 0.189 | 29.576% | 531 | 261 | 0.619 -> 0.272 | PASS/PASS | PASS/PASS |
| 10 | 10 | 0.965 | 0.279 | 71.058% | 6,320 | 870 | 1.089 -> 0.396 | PASS/PASS | PASS/PASS |
| 25 | 25 | 4.961 | 0.460 | 90.723% | 40,560 | 2,225 | 5.202 -> 0.564 | PASS/PASS | PASS/PASS |
| 50 | 50 | 19.920 | 0.754 | 96.213% | 163,610 | 4,450 | 20.351 -> 0.869 | PASS/PASS | PASS/PASS |
| 100 | 100 | 79.434 | 1.532 | 98.071% | 657,210 | 8,900 | 119.795 -> 2.041 | PASS/PASS | PASS/PASS |
| 250 | 250 | 490.031 | 3.516 | 99.282% | 4,155,610 | 22,750 | 541.533 -> 2.821 | PASS/PASS | PASS/PASS |
| 500 | 500 | 2026.719 | 6.353 | 99.687% | 16,686,110 | 45,500 | 2044.497 -> 4.546 | PASS/PASS | PASS/PASS |
| 1000 | 1000 | 8182.085 | 13.641 | 99.833% | 66,872,110 | 91,000 | 8237.912 -> 10.276 | PASS/PASS | PASS/PASS |

At 500 accounts the median improved 99.687% and redundant retained viewer projection strings fell 99.727%, meeting both requested 90% targets. The full original matrix recorded 104 passing / 8 failing scenario-size records, exit 1, 906.517s wall. Those eight failures reproduce stale intermediate frames after reentrant security revocation; all original cleanup checks passed. The identical corrected matrix recorded 112/112 passing records, exit 0, 11.594s wall, including all 112 warmups and 336 measured executions. No required scenario or size was removed.

Maximum measured corrected synchronous section across all scenarios was 11.120ms; maximum heartbeat delay was 12.590ms. No measured synchronous section exceeded 20ms or 50ms. Warmups are recorded separately (11.019ms maximum synchronous section). No acceptance target was missed in this controlled execution. The largest small-room first frame while a 1,000-account room published fell from 8344.507ms to 10.168ms. Scheduler budgets are not a hardware-independent worst-case latency guarantee.


The manager benchmark uses the actual production factory with controlled current-source fixtures. The frozen reviewed module and all transitive realtime/shared source dependencies were preserved before edits. Initial 50/500 measurements ran before implementation changes. Final comparisons use the same frozen harness, hardware, one warm-up and three measured executions per size/scenario. Construction, correctness oracles and retained-string accounting are outside timed publication windows. Event-loop probes and source dispatch/draining are harness observations, not network latency or production capacity.

See [the room benchmark](chat-room-typing-benchmark.md) for all 14 scenarios at 3/10/25/50/100/250/500/1,000 participants, CPU/heap definitions, p95/max durations, retained projections, failure provenance and outlier analysis. Multiple devices reach 2,000 legal sources without increasing production limits. Historical private conversation benchmark results retain their original date and are not reused as fresh room evidence.

## Database impact, cleanup and deployment

Guarded final cleanup status: **PASS**. Each disposable chat/realtime/messaging database reported zero other clients, fixture schemas and temporary roles. Exactly the task-owned container and its anonymous volume were removed; 5 original containers and the cached image were preserved. Reserved loopback ports were released. No database operation occurred after removal.

| Owned resource | Final remaining |
|---|---|
| Typing sources | 0 |
| Account indexes and account registrations | 0 |
| Room authority/work indexes | 0 |
| Viewer projections and retained projection characters | 0 |
| Indexed expiries | 0 |
| Timeout timers and immediate continuations | 0 |
| Pending / active room work | 0 / 0 |
| Test database clients / nonce schemas / temporary roles | 0 / 0 / 0 |
| Owned test container / anonymous volume | 0 / 0 |

The manager has no SQL dependency. Its zero-database-operation field is an architectural diagnostic, not an instrumented SQL proxy. Real browser windows separately fingerprint durable rows and private messaging state, observe PostgreSQL room notifications and count actual history/participant requests and browser sockets. Deliberate privacy/block changes and persisted test messages are measured outside healthy typing-only windows.

No new migration is required and migrations 001-027 are unchanged. The full feature still requires migration 027 and its previously documented narrow grants before first deployment. Deploy both the corrected realtime binary and web bundle to apply the server and live-region fixes. The version-1 wire remains compatible during sequential rollout; no simultaneous protocol switch or variable change is needed. Keep one realtime replica, retain explicit default-off consent, and preserve stored preferences/generations on rollback. Restart discards activity and recovery requires a new genuine edit. Do not deploy a pre-correction binary as a safe expiry rollback; use a reviewed forward correction. No production database, service, secret, infrastructure or dependency was modified.

Limits: synthetic manager measurements exclude database/network/browser cost. Browser cohorts use three rendering browsers plus authenticated socket clients, not 50 rendering browsers. Memory/GC observations are noisy and do not prove zero-byte leakage. Dense block/recovery work remains bounded but can be expensive; the measured limits and event-loop outliers are documented above. Independent replicas do not share activity. TS-CHAT-012 and unrelated features remain out of scope.

## Source control and file inventory

The corrective change contains six created and thirteen modified files. Exact final commit/PR line statistics are recorded in the delivery report.

Created:

- `benchmarks/chat-room-typing.ts`
- `docs/chat-room-typing-benchmark.md`
- `docs/ts-chat-011a-handover.md`
- `realtime/src/messaging/room-typing-population.ts`
- `tests/chat-typing-expiry-regression.test.ts`
- `tests/realtime-room-typing-scheduling.test.ts`

Modified:

- `docs/chat-rooms.md`
- `docs/messaging-typing-benchmark.md`
- `docs/realtime.md`
- `docs/ts-chat-011-handover.md`
- `package.json`
- `realtime/src/messaging/room-manager.ts`
- `realtime/src/messaging/room-typing.ts`
- `src/components/chat-messages/room-typing-controller.ts`
- `tests/browser/chat-typing-browser-performance.ts`
- `tests/browser/chat-typing-browser.test.ts`
- `tests/chat-typing-client.test.ts`
- `tests/messaging-recovery-controller.test.ts`
- `tsconfig.performance.json`

The Verification workflow is unchanged. Its existing npm test glob includes the new deterministic regression files, and performance typechecking now includes the benchmark. The separate live/private/group browser and complete chat database commands above are local executions, not claimed as CI jobs. Final normal push, exact final commit, existing PR #6 state, terminal GitHub Actions URL/status and clean working tree are verified after this handover is frozen and recorded in the delivery report/PR. GitHub may test its synthetic PR merge checkout; that preview is distinguished from an actual merge into main. No merge is authorized or performed by this corrective ticket.
