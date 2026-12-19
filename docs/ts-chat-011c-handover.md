# TS-CHAT-011C — Mixed typing activity scheduler resilience (CHAT-R20)

Current implementation, exact reproductions, 56 selected native windows, required validation and cleanup are qualified. Timing target misses remain explicitly reported; publication identity and terminal CI are verified after this document is committed.

## Scope and reviewed baseline

Reviewed baseline: `992345bd21920c24929ef8e99c723857badea263`. Continue on `feature/ts-chat-011-live-group-typing-indicators` and existing [PR #6](https://github.com/ShareMyWebStuff/tutorseekers-railway/pull/6). The corrective commit must be a new descendant of that baseline. No main merge, force push, branch deletion, migration, dependency, infrastructure or UI change is authorised by this ticket.

The earlier [011B handover](ts-chat-011b-handover.md) preserves CHAT-R19 positive-refresh fairness and its historical measurements. This correction concerns distributed ordinary explicit stops, which were not sufficiently stressed by the previous small-subset mixed workload. It must also retain CHAT-R11 through CHAT-R18.

## Confirmed root cause

The reviewed manager immediately removes a stopped source from its activity maps and indexed expiry heap, then calls the ordinary superseding scheduler path. `queue()` replaces the room's work object; `currentWork()` rejects the unfinished generator on its next continuation. This is safe against stopped-fact republication, but under distributed stops it repeatedly discards otherwise useful population and viewer progress. Later eligible viewers can receive no required update until input becomes quiet.

Positive refreshes already preserve a finite running pass and coalesce one follow-up. Simply sending stops through that positive path is insufficient: the pass holds previously captured source/account facts, so an old name, additional count or expiry contribution could survive removal. Correct progress therefore requires withdrawal-aware publication as well as bounded follow-up scheduling. Security, source, room and authority invalidations must retain their existing fences.

## Exact independent reproduction

Use the real manager with 1,000 eligible accounts, one authorised source per account, explicit typing/presence consent and valid authority/sessions. Complete initial publication, clear observations, advance 2,960ms, then run exactly 3,000 operations. The supplied stop predicate is unchanged; each operation receives exactly one scheduler continuation and a 3ms clock advance. Do not drain between operations. Record live delivery before the separate 41ms advancement and final drain.

The independent review reported 500 continuously typing accounts, 750 active accounts at completion, zero rejected events, 214 stop-abandoned calculations, zero viewers served during the nine seconds of input and all 1,000 served only afterward. A fresh permanent-test execution against the reviewed baseline reproduced those values exactly. Its expected exit 1 records the observable `0 !== 1000` liveness failure; it is not an environmental blocker. Original output remains at `dist/ts-chat-011c/exact-baseline-992345b.log`. Corrected observations are independently reproduced below.

| Observation before input stops | Fresh reviewed baseline | Corrected implementation |
|---|---:|---:|
| Accounts / input operations / logical duration | 1000 / 3000 / 9000ms | 1000 / 3000 / 9000ms |
| Accepted / rejected activity, excluding 1000 initial starts | 3000 / 0 | 3000 / 0 |
| Explicit stops / valid restarts, derived from the unchanged accepted workload | 750 / 500 | 750 / 500 |
| Required / served / starved viewers | 1000 / 0 / 1000 | 1000 / 1000 / 0 |
| First / middle / final viewer progress | no / no / no | yes / yes / yes |
| Final viewer updates during input | 0 | 213 |
| Abandoned passes because of stops | 214 | 0 |
| Pending / running work at live cutoff | 1 / 0 | 1 / 1 |
| Separate quiet settlement, new frames / served viewers | 1000 / 1000 | 1940 / 1000 |
| Cleanup | PASS, all recorded resources zero | PASS, all recorded resources zero |

The paired actual-manager replay extracts the unchanged fixture and exact case from the permanent mixed-progress suite. Its adapter only adjusts import depth, selects the actual factory and prints factory/cleanup provenance; `functionalWorkloadChanges` is empty. Both runs use the same adapter. Final files `exact-paired-v2-before.json`, `exact-paired-v2-after.json`, original command/log records and `exact-mixed-replay-provenance-v2.json` retain the comparison; earlier proof remains separately preserved. The baseline exits 1 for the expected functional failure; the candidate exits 0. The current candidate factory hash is `3dc77ce4549d77589651df7fca24ab13b06fe1ce580b9f97326f15b481f31871`, and final permanent suite hash is `cc79f479cff44efaff02ce9ec8740fd382bd143a5ab16d635da82c839a8aa42c`. Later strengthening of negative controls did not change the exact fixture/case or replay adapter. Pending/running work at the live cutoff is legitimate ongoing work, distinct from the zero-resource cleanup state.

## Revised handling and safety

An explicit stop first removes the exact authoritative activity and expiry entry. A running pass owns a map from exact activity object to immutable source/order/deadline facts. Its withdrawal callback removes the corresponding captured contribution synchronously; a later start creates a new activity object and belongs to the bounded follow-up, so it cannot reactivate the withdrawn fact. The stop preserves the running viewer cursor rather than replacing the work object.

The ordinary no-stop pass retains shared sorted-array queries. On its first captured withdrawal, the pass lazily builds one shared mutable account index, yielding while it reconciles remaining captured facts. Per-account indexed max-heaps aggregate only the admitted remaining devices; deleting the last device removes that account, while deleting its longest device can shorten the account maximum. The existing count/name/min tree gains an exact replacement operation so account contributions can decrease as well as increase. No full population is copied or recalculated per viewer.

During that yielded rebuild there is no publication, and the authority deadline remains active. Expired captured facts are discarded. After reconciliation, the remaining captured-source heap restores the exact expiry fence before any frame can be emitted. Facts that expire during the rebuild therefore cannot escape through a later viewer batch. Recovery-floor sweeps admit only facts still present in the exact-activity map; stopped lower-floor devices cannot reappear as the sweep advances. Stops arriving during or after publication update the shared index before any subsequent frame. Already emitted frames receive the ordinary bounded follow-up correction.

The source/account capacity limits, four active room jobs, one coalesced follow-up intent per room and event-loop continuation owner remain unchanged. Hard source, view, room, expiry and security invalidations still replace unsafe work through `currentWork()` and authority checks. The fixed abandonment-reason map remains aggregate-only; ordinary safe stops no longer count as abandoned security work. A previous diagnostic test now asserts zero ordinary-stop abandonment followed by exactly one first-cause session invalidation, preserving its immutable snapshot/exactly-once guarantees.

An unblocked no-stop pass retains O(S + A log A + V) population work. A stop-capable pass adds O(S + A) temporary source facts/indexes and a one-time yielded reconciliation with conservative O(S log S + S log D + S log A) work, where D is the captured device count for an account. Each captured source withdrawal updates its device heap, shared captured-source expiry heap and account tree in O(log D + log S + log A). Indexed viewer queries cost O(log A) for the bounded name prefix and self exclusion; this mixed-path qualification is explicit rather than claiming an exact linear viewer bound. Blocking adds the existing excluded-account mask/query work, and recovery floors add the existing shared ordering/sweep. The final performance comparison must quantify the cost rather than assume no regression. All per-job indexes become unreachable when the work owner settles or is cancelled, and shutdown clears running/pending owners and continuations.

Existing unchanged boundaries include source/view/subscription identity, visibility, canonical read/posting authority, consent, bilateral blocks, membership/admission, room ownership/lifecycle, session expiry/revocation and service health. The client accepts only a newer revision for its current room/subscription; server deadlines cannot extend the independent ten-second client safety limit. Recovery does not fabricate a genuine edit.

Timings remain approximately 3s refresh, 4s inactivity, 8s server activity expiry, 10s client safety expiry, 2s minimum accepted refresh and 40ms coalescing. A stop by one device must preserve another legitimate device as one distinct account, bounded by the maximum remaining legitimate device deadline. Each viewer's combined frame remains bounded by the earliest contributing authorised account and that viewer's own authority.

## Permanent regression coverage

The dedicated mixed-progress suite adds 36 deterministic cases. Its coverage includes the unchanged exact R20 and retained R19 workloads; stops at capture/sort/index/viewer boundaries; already-emitted corrections and emit re-entry; same-turn bursts and idempotent inactive stops; immediate restart/obsolete subscription; four same-session/different-session device maximum cases; earliest/unnamed/latest participant removal; recovery-floor device removal; five seeded continuous/alternating distributions; authority renewal; nine security controls; five-room fairness; hidden metadata; missed corrections, failed optional publication and interrupted cleanup. Current focused runs and the final full unit suite pass.

Existing message/authority integration, room visibility, browser reconnect/navigation, combined expiry and controller ordering tests remain in place. The actual browser suite additionally exercises a mixed stop/start during real group message delivery while preserving the draft. Diagnostics supplement rather than replace wire observations. The prior 011B stop-abandonment diagnostic now checks the new required ordinary-stop behavior before applying a hard session invalidation; its exactly-once first-cause, detached fixed-key and immutable snapshot assertions are retained.

Twenty-one additional independent oracle contracts check named and unnamed withdrawals, safe historical positive cohorts after stops, restart activation identity, multiple-device maximums, earliest expiry replacement, autonomous expiry, bilateral blocks, self exclusion across devices, consent/authority restoration, the non-sharing reader denominator, room invalidation, shorter authority deadlines, oldest pending update age and sticky live starvation after late settlement. They require a shortened device deadline to produce a correction while the previous frame is unexpired, avoid duplicate fan-out for a transient return to the exact delivered projection, and credit a genuinely pending older renewal without losing the newer arrival's age. A safe newer activation cohort can satisfy an older goal at legitimate longer or shorter current caps, while a subsequent arrival remains pending; an arbitrary old subset or one-millisecond excess cannot satisfy it. Initial canonical snapshot blocks exclude four prefix/minimum accounts and reject blocked names, stale counts and overlong deadlines in both directions. Together with nine retained contracts, all 30 passed in the focused incremental-model run (355.965ms runner; 0.563s command wall time; zero failures/skips/cancellations). Later capture/replay integration is separately qualified by the final full unit run. The permanent mixed-model test hash is `9e90cff10ef1b67e49590f89f2343ea28e5cd3674e5f6b3517612e0c00f0817f`.

Thirteen separate capture/replay contracts verify immutable descriptor/frame snapshots, original monotonic and wall-clock timestamps, insertion ordering, finite record capacity, sticky capture/overflow/visitor failures, rejection after sealing, and complete disposal. The actual-manager observer records failures outside the optional emit callback so swallowed callback exceptions cannot turn into a pass. A trace is sealed before input stops; only that prefix is replayed, and post-input settlement cannot erase a live failure. Source/model, collector and timing results retain distinct provenance.

The initial oracle run passed 21/25 and is preserved. It exposed two model defects: a three-name prefix lost the third displayed peer after self exclusion, and numeric display labels were incorrectly treated as representative source indexes when an account had multiple devices. The model now retains four prefix names and uses its canonical account-name mapping. A later permanent case demonstrated that a safe older pending renewal, filtered through a subsequent stop, could match no raw historical complete population: it failed with one delivery instead of two. Required targets now retain activation cutoffs and independent lease-history cursors and are reconciled through current exact withdrawals. The contract verifies a 50→120ms renewal at70ms latency while the newer100ms arrival remains pending atage20ms. It separately rejects an old subset with no genuinely pending renewal. No stopped actor, inflated count or overlong deadline was permitted to obtain those progress measurements. Initial failures, intermediate passes, exact command/count/time metadata and UTF-16LE log encoding remain in `dist/ts-chat-011c/oracle-contracts-ledger.json`.

| Earlier correction | Retained protection and current evidence scope |
|---|---|
| CHAT-R11 navigation | Client/subscription ordering and hide/show cases in `chat-typing-client.test.ts`; all three full typing browser executions include second-tab navigation and silent draft restoration. |
| CHAT-R12 hidden metadata | `chat-typing-privacy.test.ts`, `realtime-room-typing-continuous-privacy.test.ts` and new mixed negative controls assert unchanged protected names/counts/deadlines with actual completed viewer work. SQL and browser privacy assertions remain active. |
| CHAT-R13 fixed occupancy renewal | `realtime-room-typing-authority.test.ts` and `chat-typing-expiry-regression.test.ts` preserve fixed bulk lookups without per-transition database work. Native primary windows cross an actual renewal boundary. |
| CHAT-R14 independent visibility recovery | `realtime-room-visibility.test.ts`, `realtime-client-room-visibility-wire.test.ts` and client checking/permission cases retain independent authority and fresh-input requirements. |
| CHAT-R15 shutdown ownership | Manager/client cleanup tests, all native teardown counters and six complete browser shutdown cycles assert no retained work, indexes, sockets or timers. |
| CHAT-R16 projection efficiency | Same-hardware finite original/reviewed/current processing and retained-projection comparisons, bounded source/account indexes and full required type/unit validation remain mandatory. |
| CHAT-R17 combined expiry | `chat-typing-expiry-regression.test.ts` retains independent Sarah/James/Claire, lost correction, device MAX, viewer MIN, recovery floor and announcement tests; new mixed stops exercise those boundaries during yielded work. |
| CHAT-R18 private typing regression | Historical complete private browser 19/19 remains explicitly retained because shared private transport/authentication fixtures are unchanged; current full unit and SQL commands cover affected regressions. |
| CHAT-R19 ordinary refresh progress | Existing `realtime-room-typing-progress.test.ts`, continuous/authority suites, positive-only matrix cases and ordinary permission checks retain progress during input without a quiet period. |

## Native performance methodology and results

The actual production manager and Node.js timers ran on identical Intel(R) Xeon(R) W-2135 CPU @ 3.70GHz hardware (12 logical CPUs, v24.10.0, win32). All 56 selected current windows pass functional and cleanup gates; zero eligible required viewers starved and maximum expired display gap is zero. Worst required update delay is 377.099ms; minimum observed valid-frame margin is 1857ms.

The full current matrix has exactly 50 unique combinations: five sizes × five requested continuous shares × two orders. All ten 1,000-account matrix windows run 36 seconds across normal occupancy renewal. The reviewed baseline comparison covers 50/50 mixed activity at every size and both orders (ten cases); other baseline distribution permutations were not executed and are not implied by these tables. Additional paired original, cross-room and security fixtures retain their own rows. One already-qualified 36-second matrix window, one security window and the retained limited-stop window are reused only with exact runtime/harness/oracle hashes and recorded artifact hashes, rather than rerun to change measurements.

Continuous/alternating shares are producer cohorts, not the number simultaneously active. In cross-room rows, percentages describe the primary 1,000-account room; the other 125 viewers remain continuous, and the accounts column reports all 1,125 viewers. Percentages that cannot map to whole accounts are rounded and actual percentages are shown. The legacy limited-stop scenario's configured ratio does not describe its separate small-subset stop controls; its actual stop/restart totals remain explicit. Main native fixtures use one source/account and unique fictional account labels; separate permanent tests cover devices, dense blocks and duplicate human labels.

Input remains continuous during measurement. Two real native setup cycles establish normal per-source phases outside measurement; the original replay separately preserves initial simultaneous starts and the 2,960ms boundary. Post-input settlement never qualifies live delivery. Cross-room weighted ordering interleaves the busy room with four smaller rooms in setup and input, removing an artificial room-batched quiet slice; actual per-room input gaps are retained in each sample. The pre-change driver, exact diff and unchanged-input unit/type proofs remain separately preserved.

Expected state uses independent activation identities, source lease histories, accountMAX and viewerMIN bounds. Safe captured cohorts are reconciled through all current stops/expiry/security decisions. A genuinely pending older renewal may finish while later arrivals remain due at their original age; safe stale subsets with no relevant obligation do not count. Exact coalesced returns need no duplicate. Live CPU, memory and callback duration include the bounded recorder and its compact immutable frame snapshots. Strict expected-model replay starts only after the live prefix is sealed and native quiet settlement/cleanup finish. Replay uses the original monotonic latency and wall-clock expiry timestamps, not replay execution time, and can never credit post-cutoff frames. Collector setup and model replay cost are reported separately below; no unmeasured subtraction is called pure production CPU.

### Current and scoped baseline mixed comparisons

| Accounts / order | Continuous / alternating % | Seconds 992→C | Accepted events 992→C | Stops 992→C | Required / served 992→C | Starved 992→C | Max required delay ms 992→C | Abandoned total / stop 992→C | Max callback / loop ms 992→C | Retained projection bytes 992→C | Cleanup 992 / C |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 50/round-robin | 50 / 50 | 9→9 | 150→150 | 38→38 | 50/50→50/50 | 0→0 | 109.409→110.130 | 0/0→0/0 | 1.700/17.678→2.464/22.118 | 5050→5050 | PASS/PASS |
| 50/seeded | 50 / 50 | 9→9 | 150→150 | 38→38 | 50/50→50/50 | 0→0 | 110.314→109.806 | 0/0→0/0 | 1.669/17.695→2.931/23.413 | 5050→5050 | PASS/PASS |
| 100/round-robin | 50 / 50 | 9→9 | 300→300 | 75→75 | 100/100→100/100 | 0→0 | 51.649→49.808 | 0/0→0/0 | 4.360/19.562→2.912/20.431 | 10100→10100 | PASS/PASS |
| 100/seeded | 50 / 50 | 9→9 | 300→300 | 75→75 | 100/100→100/100 | 0→0 | 50.938→49.956 | 0/0→0/0 | 4.866/19.710→3.172/18.678 | 10100→10100 | PASS/PASS |
| 250/round-robin | 50 / 50 | 9→9 | 750→751 | 188→188 | 250/250→250/250 | 0→0 | 149.015→73.597 | 3/3→0/0 | 12.345/29.262→9.700/25.444 | 25750→25750 | PASS/PASS |
| 250/seeded | 50 / 50 | 9→9 | 750→751 | 188→189 | 250/250→250/250 | 0→0 | 146.536→58.879 | 2/2→0/0 | 8.479/20.955→4.954/24.379 | 25750→25750 | PASS/PASS |
| 500/round-robin | 50 / 50 | 9→9 | 1499→1501 | 375→375 | 500/500→500/500 | 0→0 | 264.761→66.874 | 49/49→0/0 | 7.213/25.133→10.889/30.474 | 51500→51500 | PASS/PASS |
| 500/seeded | 50 / 50 | 9→9 | 1500→1499 | 375→375 | 500/500→500/500 | 0→0 | 161.233→73.311 | 44/44→0/0 | 5.203/22.479→8.603/25.100 | 51500→51500 | PASS/PASS |
| 1000/round-robin | 50 / 50 | 36→36 | 11958→11985 | 2993→2998 | 1000/1000→1000/1000 | 190→0 | 3001.377→301.838 | 709/709→0/0 | 19.110/37.814→22.104/41.320 | 103000→103000 | PASS/PASS |
| 1000/seeded | 50 / 50 | 36→36 | 11957→12000 | 2989→3000 | 1000/1000→1000/1000 | 0→0 | 758.059→114.402 | 543/543→0/0 | 18.605/35.946→19.406/38.207 | 103000→103000 | PASS/PASS |

The selected ten-case reviewed-baseline mixed comparison has 9 functional passes and 1 functional failure; it is not described as universally failing native timers. All its windows retain legitimate input cadence, zero observer failures, strict replay and complete cleanup. A viewer counted as served at least once can still be starved by a later overdue required update; live deadline/age failures remain sticky and are not erased by eventual or quiet delivery. Expired display gaps are reported independently. In this run the 1,000-account round-robin baseline serves all 1,000 at least once but records 190 overdue/starved viewers, 3,001.377ms maximum required delay and 709 stop-abandoned passes; the seeded baseline passes at 758.059ms despite 543 stop-abandoned passes. The deterministic exact replay remains the stable proof of the original 214-abandonment defect.

The complete selected scenario records follow.

| Implementation / scenario / pattern | Accounts | Requested continuous % (actual continuous/alternating %) | Seconds | Accepted events / stops / restarts | Required / served / starved | Max required delay ms | Started / completed / abandoned (reasons) | Max sync / loop ms | Retained bytes | Cleanup |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 992 baseline / sustained-mixed-activity / round-robin | 50 | 50 (50/50) | 9 | 150 / 38 / 25 | 50 / 50 / 0 | 109.409 | 150 / 150 / 0 (none) | 1.700 / 17.678 | 5050 | PASS |
| 992 baseline / sustained-mixed-activity / seeded | 50 | 50 (50/50) | 9 | 150 / 38 / 25 | 50 / 50 / 0 | 110.314 | 150 / 150 / 0 (none) | 1.669 / 17.695 | 5050 | PASS |
| 992 baseline / sustained-mixed-activity / round-robin | 100 | 50 (50/50) | 9 | 300 / 75 / 50 | 100 / 100 / 0 | 51.649 | 150 / 150 / 0 (none) | 4.360 / 19.562 | 10100 | PASS |
| 992 baseline / sustained-mixed-activity / seeded | 100 | 50 (50/50) | 9 | 300 / 75 / 50 | 100 / 100 / 0 | 50.938 | 150 / 150 / 0 (none) | 4.866 / 19.710 | 10100 | PASS |
| 992 baseline / sustained-mixed-activity / round-robin | 250 | 50 (50/50) | 9 | 750 / 188 / 125 | 250 / 250 / 0 | 149.015 | 166 / 163 / 3 (stop:3) | 12.345 / 29.262 | 25750 | PASS |
| 992 baseline / sustained-mixed-activity / seeded | 250 | 50 (50/50) | 9 | 750 / 188 / 125 | 250 / 250 / 0 | 146.536 | 172 / 169 / 2 (stop:2) | 8.479 / 20.955 | 25750 | PASS |
| 992 baseline / sustained-mixed-activity / round-robin | 500 | 50 (50/50) | 9 | 1499 / 375 / 250 | 500 / 500 / 0 | 264.761 | 181 / 132 / 49 (stop:49) | 7.213 / 25.133 | 51500 | PASS |
| 992 baseline / sustained-mixed-activity / seeded | 500 | 50 (50/50) | 9 | 1500 / 375 / 250 | 500 / 500 / 0 | 161.233 | 177 / 133 / 44 (stop:44) | 5.203 / 22.479 | 51500 | PASS |
| 992 baseline / sustained-mixed-activity / round-robin | 1000 | 50 (50/50) | 36 | 11958 / 2993 / 2738 | 1000 / 1000 / 190 | 3001.377 | 762 / 53 / 709 (stop:709) | 19.110 / 37.814 | 103000 | PASS |
| 992 baseline / sustained-mixed-activity / seeded | 1000 | 50 (50/50) | 36 | 11957 / 2989 / 2738 | 1000 / 1000 / 0 | 758.059 | 762 / 219 / 543 (stop:543) | 18.605 / 35.946 | 103000 | PASS |
| 992 baseline / mixed-cross-room-fairness / round-robin | 1125 | 50 (50/50) | 36 | 13476 / 2995 / 2745 | 1125 / 1125 / 209 | 1502.782 | 2272 / 1567 / 705 (stop:705) | 19.040 / 44.728 | 115605 | PASS |
| 992 baseline / mixed-security-invalidation / round-robin | 1000 | 50 (50/50) | 36 | 11806 / 2951 / 2702 | 1000 / 1000 / 208 | 2722.919 | 766 / 99 / 666 (stop:666) | 25.123 / 41.026 | 103000 | PASS |
| 992 baseline / original-mixed-reproduction / round-robin | 1000 | 50 (50/50) | 9 | 2999 / 750 / 500 | 1000 / 1000 / 205 | 2944.677 | 190 / 12 / 178 (stop:178) | 6.887 / 22.577 | 103000 | PASS |
| C / sustained-mixed-activity / round-robin | 1000 | 50 (50/50) | 36 | 11985 / 2998 / 2746 | 1000 / 1000 / 0 | 301.838 | 764 / 764 / 0 (none) | 22.104 / 41.320 | 103000 | PASS |
| C / mixed-security-invalidation / round-robin | 1000 | 50 (50/50) | 36 | 11963 / 2990 / 2741 | 1000 / 1000 / 0 | 326.422 | 756 / 756 / 0 (none) | 14.613 / 46.072 | 103000 | PASS |
| C / mixed-start-stop-refresh / round-robin | 1000 | 100 (100/0) | 12 | 4001 / 40 / 40 | 1000 / 1000 / 0 | 77.264 | 243 / 243 / 0 (none) | 8.597 / 26.329 | 103000 | PASS |
| C / sustained-mixed-activity / round-robin | 50 | 100 (100/0) | 9 | 150 / 0 / 0 | 50 / 50 / 0 | 49.179 | 150 / 150 / 0 (none) | 3.069 / 19.104 | 5050 | PASS |
| C / sustained-mixed-activity / seeded | 50 | 100 (100/0) | 9 | 150 / 0 / 0 | 50 / 50 / 0 | 54.104 | 150 / 150 / 0 (none) | 4.524 / 24.609 | 5050 | PASS |
| C / sustained-mixed-activity / round-robin | 50 | 90 (90/10) | 9 | 150 / 8 / 5 | 50 / 50 / 0 | 48.875 | 150 / 150 / 0 (none) | 1.650 / 18.235 | 5050 | PASS |
| C / sustained-mixed-activity / seeded | 50 | 90 (90/10) | 9 | 150 / 8 / 5 | 50 / 50 / 0 | 108.835 | 150 / 150 / 0 (none) | 2.347 / 18.416 | 5050 | PASS |
| C / sustained-mixed-activity / round-robin | 50 | 75 (74/26) | 9 | 150 / 20 / 13 | 50 / 50 / 0 | 108.651 | 149 / 149 / 0 (none) | 2.924 / 21.512 | 5050 | PASS |
| C / sustained-mixed-activity / seeded | 50 | 75 (74/26) | 9 | 150 / 20 / 13 | 50 / 50 / 0 | 51.094 | 150 / 150 / 0 (none) | 4.171 / 20.398 | 5050 | PASS |
| C / sustained-mixed-activity / round-robin | 50 | 50 (50/50) | 9 | 150 / 38 / 25 | 50 / 50 / 0 | 110.130 | 149 / 149 / 0 (none) | 2.464 / 22.118 | 5050 | PASS |
| C / sustained-mixed-activity / seeded | 50 | 50 (50/50) | 9 | 150 / 38 / 25 | 50 / 50 / 0 | 109.806 | 150 / 150 / 0 (none) | 2.931 / 23.413 | 5050 | PASS |
| C / sustained-mixed-activity / round-robin | 50 | 25 (24/76) | 9 | 150 / 57 / 38 | 50 / 50 / 0 | 109.770 | 150 / 150 / 0 (none) | 8.145 / 24.347 | 5050 | PASS |
| C / sustained-mixed-activity / seeded | 50 | 25 (24/76) | 9 | 150 / 57 / 38 | 50 / 50 / 0 | 110.190 | 150 / 150 / 0 (none) | 1.759 / 20.906 | 5050 | PASS |
| C / sustained-mixed-activity / round-robin | 100 | 100 (100/0) | 9 | 300 / 0 / 0 | 100 / 100 / 0 | 52.633 | 149 / 149 / 0 (none) | 5.007 / 43.024 | 10100 | PASS |
| C / sustained-mixed-activity / seeded | 100 | 100 (100/0) | 9 | 300 / 0 / 0 | 100 / 100 / 0 | 56.046 | 150 / 150 / 0 (none) | 3.253 / 19.235 | 10100 | PASS |
| C / sustained-mixed-activity / round-robin | 100 | 90 (90/10) | 9 | 300 / 15 / 10 | 100 / 100 / 0 | 50.062 | 151 / 151 / 0 (none) | 3.327 / 25.264 | 10100 | PASS |
| C / sustained-mixed-activity / seeded | 100 | 90 (90/10) | 9 | 300 / 15 / 10 | 100 / 100 / 0 | 51.638 | 150 / 150 / 0 (none) | 4.976 / 20.169 | 10100 | PASS |
| C / sustained-mixed-activity / round-robin | 100 | 75 (75/25) | 9 | 300 / 38 / 25 | 100 / 100 / 0 | 59.739 | 150 / 150 / 0 (none) | 9.296 / 25.330 | 10100 | PASS |
| C / sustained-mixed-activity / seeded | 100 | 75 (75/25) | 9 | 300 / 38 / 25 | 100 / 100 / 0 | 70.467 | 149 / 149 / 0 (none) | 5.545 / 71.827 | 10100 | PASS |
| C / sustained-mixed-activity / round-robin | 100 | 50 (50/50) | 9 | 300 / 75 / 50 | 100 / 100 / 0 | 49.808 | 149 / 149 / 0 (none) | 2.912 / 20.431 | 10100 | PASS |
| C / sustained-mixed-activity / seeded | 100 | 50 (50/50) | 9 | 300 / 75 / 50 | 100 / 100 / 0 | 49.956 | 149 / 149 / 0 (none) | 3.172 / 18.678 | 10100 | PASS |
| C / sustained-mixed-activity / round-robin | 100 | 25 (25/75) | 9 | 300 / 113 / 75 | 100 / 100 / 0 | 56.122 | 150 / 150 / 0 (none) | 2.707 / 23.020 | 10100 | PASS |
| C / sustained-mixed-activity / seeded | 100 | 25 (25/75) | 9 | 300 / 113 / 75 | 100 / 100 / 0 | 50.257 | 150 / 150 / 0 (none) | 3.290 / 18.661 | 10100 | PASS |
| C / sustained-mixed-activity / round-robin | 250 | 100 (100/0) | 9 | 751 / 0 / 0 | 250 / 250 / 0 | 55.570 | 168 / 168 / 0 (none) | 4.793 / 21.316 | 25750 | PASS |
| C / sustained-mixed-activity / seeded | 250 | 100 (100/0) | 9 | 751 / 0 / 0 | 250 / 250 / 0 | 59.655 | 169 / 169 / 0 (none) | 4.816 / 19.841 | 25750 | PASS |
| C / sustained-mixed-activity / round-robin | 250 | 90 (90/10) | 9 | 750 / 38 / 25 | 250 / 250 / 0 | 59.584 | 168 / 168 / 0 (none) | 9.611 / 24.822 | 25750 | PASS |
| C / sustained-mixed-activity / seeded | 250 | 90 (90/10) | 9 | 751 / 38 / 25 | 250 / 250 / 0 | 60.761 | 170 / 170 / 0 (none) | 5.920 / 22.839 | 25750 | PASS |
| C / sustained-mixed-activity / round-robin | 250 | 75 (74.800/25.200) | 9 | 751 / 95 / 64 | 250 / 250 / 0 | 74.040 | 169 / 169 / 0 (none) | 13.980 / 44.433 | 25750 | PASS |
| C / sustained-mixed-activity / seeded | 250 | 75 (74.800/25.200) | 9 | 750 / 95 / 63 | 250 / 250 / 0 | 61.838 | 170 / 170 / 0 (none) | 6.227 / 25.248 | 25750 | PASS |
| C / sustained-mixed-activity / round-robin | 250 | 50 (50/50) | 9 | 751 / 188 / 126 | 250 / 250 / 0 | 73.597 | 167 / 167 / 0 (none) | 9.700 / 25.444 | 25750 | PASS |
| C / sustained-mixed-activity / seeded | 250 | 50 (50/50) | 9 | 751 / 189 / 125 | 250 / 250 / 0 | 58.879 | 170 / 170 / 0 (none) | 4.954 / 24.379 | 25750 | PASS |
| C / sustained-mixed-activity / round-robin | 250 | 25 (24.800/75.200) | 9 | 750 / 282 / 188 | 250 / 250 / 0 | 74.809 | 167 / 167 / 0 (none) | 13.380 / 27.951 | 25750 | PASS |
| C / sustained-mixed-activity / seeded | 250 | 25 (24.800/75.200) | 9 | 751 / 283 / 188 | 250 / 250 / 0 | 63.593 | 169 / 169 / 0 (none) | 6.734 / 21.987 | 25750 | PASS |
| C / sustained-mixed-activity / round-robin | 500 | 100 (100/0) | 9 | 1501 / 0 / 0 | 500 / 500 / 0 | 65.441 | 176 / 175 / 0 (none) | 7.854 / 22.430 | 51500 | PASS |
| C / sustained-mixed-activity / seeded | 500 | 100 (100/0) | 9 | 1497 / 0 / 0 | 500 / 500 / 0 | 69.841 | 176 / 176 / 0 (none) | 9.357 / 27.345 | 51500 | PASS |
| C / sustained-mixed-activity / round-robin | 500 | 90 (90/10) | 9 | 1499 / 75 / 50 | 500 / 500 / 0 | 68.033 | 175 / 175 / 0 (none) | 8.068 / 24.183 | 51500 | PASS |
| C / sustained-mixed-activity / seeded | 500 | 90 (90/10) | 9 | 1499 / 75 / 49 | 500 / 500 / 0 | 68.716 | 176 / 176 / 0 (none) | 8.121 / 24.510 | 51500 | PASS |
| C / sustained-mixed-activity / round-robin | 500 | 75 (75/25) | 9 | 1500 / 188 / 125 | 500 / 500 / 0 | 66.570 | 180 / 180 / 0 (none) | 9.398 / 30.900 | 51500 | PASS |
| C / sustained-mixed-activity / seeded | 500 | 75 (75/25) | 9 | 1500 / 188 / 125 | 500 / 500 / 0 | 69.231 | 175 / 175 / 0 (none) | 8.560 / 22.577 | 51500 | PASS |
| C / sustained-mixed-activity / round-robin | 500 | 50 (50/50) | 9 | 1501 / 375 / 251 | 500 / 500 / 0 | 66.874 | 183 / 183 / 0 (none) | 10.889 / 30.474 | 51500 | PASS |
| C / sustained-mixed-activity / seeded | 500 | 50 (50/50) | 9 | 1499 / 375 / 249 | 500 / 500 / 0 | 73.311 | 178 / 178 / 0 (none) | 8.603 / 25.100 | 51500 | PASS |
| C / sustained-mixed-activity / round-robin | 500 | 25 (25/75) | 9 | 1500 / 563 / 375 | 500 / 500 / 0 | 68.200 | 182 / 181 / 0 (none) | 7.577 / 25.575 | 51500 | PASS |
| C / sustained-mixed-activity / seeded | 500 | 25 (25/75) | 9 | 1499 / 563 / 374 | 500 / 500 / 0 | 115.889 | 180 / 180 / 0 (none) | 19.843 / 28.361 | 51500 | PASS |
| C / sustained-mixed-activity / round-robin | 1000 | 100 (100/0) | 36 | 11985 / 0 / 0 | 1000 / 1000 / 0 | 92.440 | 756 / 756 / 0 (none) | 20.987 / 40.993 | 103000 | PASS |
| C / sustained-mixed-activity / seeded | 1000 | 100 (100/0) | 36 | 11992 / 0 / 0 | 1000 / 1000 / 0 | 99.925 | 743 / 742 / 0 (none) | 17.621 / 40.042 | 103000 | PASS |
| C / sustained-mixed-activity / round-robin | 1000 | 90 (90/10) | 36 | 11994 / 600 / 550 | 1000 / 1000 / 0 | 182.644 | 755 / 755 / 0 (none) | 18.636 / 37.782 | 103000 | PASS |
| C / sustained-mixed-activity / seeded | 1000 | 90 (90/10) | 36 | 11997 / 600 / 550 | 1000 / 1000 / 0 | 78.502 | 747 / 747 / 0 (none) | 16.829 / 34.079 | 103000 | PASS |
| C / sustained-mixed-activity / round-robin | 1000 | 75 (75/25) | 36 | 11988 / 1498 / 1374 | 1000 / 1000 / 0 | 282.947 | 756 / 756 / 0 (none) | 34.139 / 50.135 | 103000 | PASS |
| C / sustained-mixed-activity / seeded | 1000 | 75 (75/25) | 36 | 11985 / 1496 / 1372 | 1000 / 1000 / 0 | 167.840 | 745 / 744 / 0 (none) | 29.848 / 48.726 | 103000 | PASS |
| C / sustained-mixed-activity / round-robin | 1000 | 25 (25/75) | 36 | 11982 / 4495 / 4120 | 1000 / 1000 / 0 | 377.099 | 767 / 766 / 0 (none) | 19.737 / 43.680 | 103000 | PASS |
| C / sustained-mixed-activity / seeded | 1000 | 25 (25/75) | 36 | 11983 / 4493 / 4118 | 1000 / 1000 / 0 | 234.387 | 761 / 761 / 0 (none) | 19.745 / 42.009 | 103000 | PASS |
| C / sustained-mixed-activity / seeded | 1000 | 50 (50/50) | 36 | 12000 / 3000 / 2750 | 1000 / 1000 / 0 | 114.402 | 757 / 756 / 0 (none) | 19.406 / 38.207 | 103000 | PASS |
| C / mixed-cross-room-fairness / round-robin | 1125 | 50 (50/50) | 36 | 13487 / 2997 / 2747 | 1125 / 1125 / 0 | 351.477 | 2268 / 2268 / 0 (none) | 20.368 / 38.371 | 115605 | PASS |
| C / mixed-cross-room-fairness / seeded | 1125 | 50 (50/50) | 36 | 13488 / 2998 / 2748 | 1125 / 1125 / 0 | 227.375 | 1914 / 1912 / 1 (authority:1) | 22.262 / 35.488 | 115605 | PASS |
| C / mixed-security-invalidation / seeded | 1000 | 50 (50/50) | 36 | 11925 / 2978 / 2729 | 1000 / 1000 / 0 | 199.737 | 758 / 757 / 0 (none) | 21.319 / 42.664 | 103000 | PASS |
| C / original-mixed-reproduction / round-robin | 1000 | 50 (50/50) | 9 | 3000 / 750 / 500 | 1000 / 1000 / 0 | 174.846 | 178 / 178 / 0 (none) | 23.835 / 57.344 | 103000 | PASS |

### Latency, CPU, memory and separate settlement

| Implementation / scenario / size / pattern / share | Accepted starts / refreshes / rejected | Delivered median / p95 / p99 ms | Input min / median / p95 / p99 / max ms | Max continuing / raw source interval ms | Max expired gap / minimum validity ms | Pending / active peaks | CPU user+system ms / heap delta / RSS bytes | Separate settling ms / fresh |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 992 baseline / sustained-mixed-activity / 50 / round-robin / 50 | 25 / 87 / 0 | 47.100 / 48.350 / 48.795 | 46.723 / 61.993 / 63.502 / 76.509 / 76.853 | 3032.715 / 6021 | 0 / 4919 | 1 / 1 | 344 / 2471136 / 102965248 | 0.043 / 50 |
| 992 baseline / sustained-mixed-activity / 50 / seeded / 50 | 25 / 87 / 0 | 47.163 / 48.363 / 48.853 | 46.394 / 61.911 / 63.317 / 76.432 / 76.503 | 3036.430 / 6025 | 0 / 4916 | 1 / 1 | 219 / 5533176 / 117252096 | 0.021 / 50 |
| 992 baseline / sustained-mixed-activity / 100 / round-robin / 50 | 50 / 175 / 0 | 47.611 / 49.098 / 50.377 | 15.115 / 30.999 / 32.135 / 40.633 / 43.895 | 3019.115 / 6031 | 0 / 4918 | 1 / 1 | 219 / 16966560 / 132739072 | 0.022 / 100 |
| 992 baseline / sustained-mixed-activity / 100 / seeded / 50 | 50 / 175 / 0 | 47.718 / 49.148 / 49.977 | 15.199 / 30.985 / 32.143 / 44.628 / 46.269 | 3021.850 / 6031 | 0 / 4929 | 1 / 1 | 297 / 26950672 / 161071104 | 0.039 / 100 |
| 992 baseline / sustained-mixed-activity / 250 / round-robin / 50 | 125 / 437 / 0 | 47.384 / 51.568 / 66.796 | 0.085 / 15.205 / 17.126 / 24.458 / 27.689 | 3016.517 / 6066 | 0 / 4813 | 1 / 1 | 1109 / 16743680 / 182833152 | 18.714 / 250 |
| 992 baseline / sustained-mixed-activity / 250 / seeded / 50 | 125 / 437 / 0 | 46.589 / 50.769 / 57.232 | 0.111 / 15.136 / 16.200 / 26.631 / 27.594 | 3016.840 / 6033 | 0 / 4843 | 1 / 1 | 735 / 40063568 / 254435328 | 2.372 / 250 |
| 992 baseline / sustained-mixed-activity / 500 / round-robin / 50 | 250 / 874 / 0 | 47.600 / 139.804 / 247.046 | 0.023 / 2.335 / 15.885 / 17.909 / 20.764 | 3014.793 / 6080 | 0 / 4740 | 1 / 1 | 1328 / 45762096 / 263274496 | 21.865 / 500 |
| 992 baseline / sustained-mixed-activity / 500 / seeded / 50 | 250 / 875 / 0 | 48.512 / 108.631 / 155.692 | 0.017 / 0.359 / 15.948 / 17.916 / 18.762 | 3017.481 / 6029 | 0 / 4829 | 1 / 1 | 1391 / 38856680 / 272883712 | 6.279 / 500 |
| 992 baseline / sustained-mixed-activity / 1000 / round-robin / 50 | 2738 / 6227 / 32 | 51.488 / 379.208 / 849.771 | 0.004 / 0.103 / 15.556 / 15.936 / 30.022 | 6008.474 / 12041 | 0 / 235 | 1 / 1 | 7501 / 116590864 / 338812928 | 22.233 / 1000 |
| 992 baseline / sustained-mixed-activity / 1000 / seeded / 50 | 2738 / 6230 / 30 | 54.952 / 243.812 / 409.591 | 0.003 / 0.097 / 15.553 / 16.237 / 30.475 | 6012.028 / 12011 | 0 / 1931 | 1 / 1 | 8751 / 184311704 / 932913152 | 55.217 / 1000 |
| 992 baseline / mixed-cross-room-fairness / 1000 / round-robin / 50 | 2745 / 7736 / 18 | 52.155 / 373.484 / 842.486 | 0.001 / 0.071 / 15.472 / 15.944 / 29.958 | 6021.258 / 12016 | 0 / 1753 | 5 / 4 | 7829 / 146337200 / 323923968 | 42.149 / 1125 |
| 992 baseline / mixed-security-invalidation / 1000 / round-robin / 50 | 2702 / 6153 / 143 | 51.413 / 381.765 / 753.405 | 0.001 / 0.094 / 15.524 / 15.923 / 40.093 | 6012.886 / 12015 | 0 / 1520 | 1 / 1 | 7141 / 114818816 / 302858240 | 9.788 / 1000 |
| 992 baseline / original-mixed-reproduction / 1000 / round-robin / 50 | 500 / 1749 / 0 | 50.556 / 370.623 / 877.499 | 0.013 / 0.106 / 15.598 / 15.945 / 18.652 | 3014.961 / 9055 | 0 / 127 | 1 / 1 | 2343 / 53534072 / 226816000 | 11.880 / 1000 |
| C / sustained-mixed-activity / 1000 / round-robin / 50 | 2746 / 6241 / 12 | 51.295 / 60.296 / 71.771 | 0.002 / 0.110 / 15.631 / 16.688 / 31.896 | 5994.175 / 12041 | 0 / 1954 | 1 / 1 | 14203 / 357205640 / 560267264 | 41.484 / 1000 |
| C / mixed-security-invalidation / 1000 / round-robin / 50 | 2741 / 6232 / 22 | 51.174 / 65.368 / 110.209 | 0.001 / 0.118 / 15.591 / 16.673 / 24.190 | 6011.282 / 12006 | 0 / 1940 | 1 / 1 | 13125 / 428783744 / 619298816 | 27.802 / 1000 |
| C / mixed-start-stop-refresh / 1000 / round-robin / 100 | 40 / 3921 / 0 | 52.114 / 67.081 / 71.462 | 0.014 / 0.087 / 15.456 / 16.471 / 19.206 | 3017.438 / 6056 | 0 / 1887 | 1 / 1 | 5327 / 149500608 / 332447744 | 39.867 / 1000 |
| C / sustained-mixed-activity / 50 / round-robin / 100 | 0 / 150 / 0 | 47.179 / 48.457 / 48.835 | 46.898 / 61.932 / 63.569 / 77.058 / 77.485 | 3032.454 / 3032 | 0 / 4920 | 1 / 1 | 282 / 6335792 / 104214528 | 15.381 / 50 |
| C / sustained-mixed-activity / 50 / seeded / 100 | 0 / 150 / 0 | 47.292 / 48.559 / 49.296 | 46.426 / 61.848 / 63.402 / 64.059 / 70.668 | 3033.090 / 3033 | 0 / 4920 | 1 / 1 | 47 / 8032888 / 125140992 | 0.022 / 50 |
| C / sustained-mixed-activity / 50 / round-robin / 90 | 5 / 137 / 0 | 47.211 / 48.410 / 48.676 | 47.110 / 61.834 / 63.509 / 75.156 / 77.007 | 3035.827 / 6018 | 0 / 4917 | 1 / 1 | 249 / 5690824 / 100352000 | 0.020 / 50 |
| C / sustained-mixed-activity / 50 / seeded / 90 | 5 / 137 / 0 | 47.114 / 48.435 / 49.257 | 46.709 / 61.747 / 63.633 / 78.196 / 78.264 | 3034.667 / 6016 | 0 / 4918 | 1 / 1 | 188 / 6050056 / 116547584 | 0.018 / 50 |
| C / sustained-mixed-activity / 50 / round-robin / 75 | 13 / 117 / 0 | 47.146 / 48.438 / 48.910 | 46.655 / 61.725 / 63.629 / 75.855 / 75.974 | 3026.354 / 6023 | 0 / 4926 | 1 / 1 | 109 / 8552136 / 127950848 | 15.811 / 50 |
| C / sustained-mixed-activity / 50 / seeded / 75 | 13 / 117 / 0 | 47.318 / 48.412 / 48.933 | 46.760 / 61.878 / 63.647 / 76.503 / 76.685 | 3029.106 / 6016 | 0 / 4924 | 1 / 1 | 234 / 6132408 / 138985472 | 0.041 / 50 |
| C / sustained-mixed-activity / 50 / round-robin / 50 | 25 / 87 / 0 | 47.282 / 48.661 / 51.244 | 46.547 / 61.947 / 63.604 / 68.981 / 77.175 | 3024.538 / 6026 | 0 / 4924 | 1 / 1 | 47 / 6703344 / 161972224 | 15.087 / 50 |
| C / sustained-mixed-activity / 50 / seeded / 50 | 25 / 87 / 0 | 47.186 / 48.382 / 49.108 | 46.311 / 61.891 / 63.399 / 76.418 / 76.498 | 3031.489 / 6029 | 0 / 4918 | 1 / 1 | 250 / 5659872 / 161681408 | 0.020 / 50 |
| C / sustained-mixed-activity / 50 / round-robin / 25 | 38 / 55 / 0 | 47.262 / 48.331 / 48.934 | 46.696 / 61.883 / 63.412 / 64.162 / 74.969 | 3036.032 / 6026 | 0 / 4916 | 1 / 1 | 125 / 5418336 / 162222080 | 0.018 / 50 |
| C / sustained-mixed-activity / 50 / seeded / 25 | 38 / 55 / 0 | 47.271 / 48.538 / 48.825 | 46.549 / 61.959 / 63.634 / 75.124 / 75.782 | 3026.515 / 6035 | 0 / 4912 | 1 / 1 | 63 / 2888048 / 164904960 | 0.017 / 50 |
| C / sustained-mixed-activity / 100 / round-robin / 100 | 0 / 300 / 0 | 47.854 / 49.393 / 51.220 | 0.113 / 31.036 / 32.149 / 44.125 / 60.712 | 3038.352 / 3039 | 0 / 4909 | 1 / 1 | 328 / 14568520 / 221704192 | 31.349 / 100 |
| C / sustained-mixed-activity / 100 / seeded / 100 | 0 / 300 / 0 | 47.749 / 49.025 / 49.991 | 14.953 / 31.008 / 32.210 / 43.935 / 45.606 | 3023.608 / 3024 | 0 / 4929 | 1 / 1 | 266 / 13652160 / 235868160 | 0.019 / 100 |
| C / sustained-mixed-activity / 100 / round-robin / 90 | 10 / 275 / 0 | 47.537 / 49.033 / 49.558 | 14.997 / 30.967 / 32.117 / 41.280 / 44.660 | 3024.577 / 6022 | 0 / 4928 | 1 / 1 | 344 / 16412640 / 235139072 | 0.021 / 100 |
| C / sustained-mixed-activity / 100 / seeded / 90 | 10 / 275 / 0 | 47.573 / 49.096 / 49.865 | 15.410 / 30.994 / 32.113 / 43.957 / 45.703 | 3022.964 / 6028 | 0 / 4920 | 1 / 1 | 328 / 12920936 / 237125632 | 0.020 / 100 |
| C / sustained-mixed-activity / 100 / round-robin / 75 | 25 / 237 / 0 | 47.658 / 49.331 / 52.881 | 15.486 / 31.017 / 32.029 / 40.687 / 44.869 | 3022.761 / 6022 | 0 / 4927 | 1 / 1 | 391 / 12804904 / 235220992 | 0.022 / 100 |
| C / sustained-mixed-activity / 100 / seeded / 75 | 25 / 237 / 0 | 47.752 / 49.169 / 55.488 | 0.317 / 31.034 / 32.389 / 44.739 / 64.976 | 3023.639 / 6028 | 0 / 4927 | 1 / 1 | 484 / 10706656 / 236310528 | 30.689 / 100 |
| C / sustained-mixed-activity / 100 / round-robin / 50 | 50 / 175 / 0 | 47.533 / 48.859 / 49.299 | 15.038 / 30.963 / 32.102 / 44.876 / 45.071 | 3025.092 / 6035 | 0 / 4922 | 1 / 1 | 328 / 9039128 / 236605440 | 15.584 / 100 |
| C / sustained-mixed-activity / 100 / seeded / 50 | 50 / 175 / 0 | 47.616 / 48.958 / 49.518 | 15.099 / 30.932 / 32.145 / 44.128 / 45.524 | 3019.214 / 6034 | 0 / 4928 | 1 / 1 | 172 / 55166160 / 236392448 | 4.076 / 100 |
| C / sustained-mixed-activity / 100 / round-robin / 25 | 75 / 112 / 0 | 47.481 / 48.965 / 53.017 | 14.936 / 30.964 / 32.674 / 45.125 / 46.339 | 3017.930 / 6051 | 0 / 4900 | 1 / 1 | 187 / 51375568 / 237711360 | 0.020 / 100 |
| C / sustained-mixed-activity / 100 / seeded / 25 | 75 / 112 / 0 | 47.590 / 48.908 / 49.512 | 15.555 / 30.973 / 31.995 / 33.760 / 43.566 | 3018.741 / 6033 | 0 / 4930 | 1 / 1 | 343 / 50903136 / 236855296 | 0.066 / 100 |
| C / sustained-mixed-activity / 250 / round-robin / 100 | 0 / 751 / 0 | 47.293 / 50.862 / 53.618 | 0.122 / 15.213 / 16.823 / 26.389 / 27.848 | 3019.340 / 3033 | 0 / 4918 | 1 / 1 | 750 / 37251376 / 241692672 | 0.048 / 250 |
| C / sustained-mixed-activity / 250 / seeded / 100 | 0 / 751 / 0 | 47.312 / 51.069 / 53.299 | 0.102 / 15.208 / 17.309 / 26.553 / 27.614 | 3012.279 / 3028 | 0 / 4921 | 1 / 1 | 937 / 28989968 / 247709696 | 3.688 / 250 |
| C / sustained-mixed-activity / 250 / round-robin / 90 | 25 / 687 / 0 | 47.135 / 50.937 / 53.427 | 0.092 / 15.220 / 16.985 / 26.358 / 27.818 | 3020.813 / 6052 | 0 / 4897 | 1 / 1 | 563 / 29061088 / 250093568 | 33.934 / 250 |
| C / sustained-mixed-activity / 250 / seeded / 90 | 25 / 688 / 0 | 46.650 / 52.668 / 58.208 | 0.063 / 15.159 / 17.760 / 27.093 / 27.783 | 3018.251 / 6062 | 0 / 4887 | 1 / 1 | 1156 / 54418744 / 251543552 | 21.249 / 250 |
| C / sustained-mixed-activity / 250 / round-robin / 75 | 64 / 592 / 0 | 47.126 / 51.168 / 58.140 | 0.045 / 15.123 / 17.410 / 27.035 / 39.519 | 3024.408 / 6036 | 0 / 4913 | 1 / 1 | 1015 / 50253912 / 250212352 | 19.537 / 250 |
| C / sustained-mixed-activity / 250 / seeded / 75 | 63 / 592 / 0 | 46.574 / 52.702 / 59.143 | 0.072 / 15.132 / 17.966 / 26.508 / 27.845 | 3018.196 / 6035 | 0 / 4919 | 1 / 1 | 1000 / 59829136 / 250990592 | 0.046 / 250 |
| C / sustained-mixed-activity / 250 / round-robin / 50 | 126 / 437 / 0 | 47.249 / 51.426 / 57.553 | 0.061 / 15.191 / 17.671 / 26.964 / 28.066 | 3019.836 / 6036 | 0 / 4906 | 1 / 1 | 922 / 23189848 / 248799232 | 34.297 / 250 |
| C / sustained-mixed-activity / 250 / seeded / 50 | 125 / 437 / 0 | 46.784 / 50.665 / 54.261 | 0.079 / 15.091 / 17.188 / 26.726 / 27.459 | 3016.116 / 6031 | 0 / 4922 | 1 / 1 | 797 / 51030992 / 254394368 | 18.959 / 250 |
| C / sustained-mixed-activity / 250 / round-robin / 25 | 188 / 280 / 0 | 47.452 / 52.829 / 61.491 | 0.085 / 15.167 / 17.639 / 26.650 / 28.201 | 3015.155 / 6069 | 0 / 4882 | 1 / 1 | 969 / 30413384 / 252309504 | 3.321 / 250 |
| C / sustained-mixed-activity / 250 / seeded / 25 | 188 / 280 / 0 | 46.933 / 51.299 / 56.994 | 0.086 / 15.120 / 17.595 / 26.549 / 28.237 | 3011.889 / 6021 | 0 / 4924 | 1 / 1 | 547 / 36787856 / 250953728 | 19.017 / 250 |
| C / sustained-mixed-activity / 500 / round-robin / 100 | 0 / 1501 / 0 | 48.840 / 60.934 / 63.085 | 0.018 / 2.541 / 15.966 / 18.180 / 20.591 | 3016.820 / 3054 | 0 / 4892 | 1 / 1 | 1499 / 70035224 / 263958528 | 5.287 / 500 |
| C / sustained-mixed-activity / 500 / seeded / 100 | 0 / 1497 / 4 | 49.132 / 60.989 / 66.076 | 0.020 / 2.976 / 15.887 / 18.408 / 26.756 | 3015.236 / 6022 | 0 / 1939 | 1 / 1 | 1766 / 66344616 / 266940416 | 7.215 / 500 |
| C / sustained-mixed-activity / 500 / round-robin / 90 | 50 / 1374 / 0 | 48.928 / 61.275 / 63.661 | 0.017 / 2.663 / 15.986 / 18.219 / 20.434 | 3015.079 / 6038 | 0 / 4902 | 1 / 1 | 1641 / 76610384 / 266133504 | 37.545 / 500 |
| C / sustained-mixed-activity / 500 / seeded / 90 | 49 / 1375 / 0 | 48.583 / 61.180 / 63.367 | 0.020 / 3.198 / 15.994 / 18.588 / 20.305 | 3014.936 / 6083 | 0 / 4857 | 1 / 1 | 1765 / 68375944 / 269836288 | 6.967 / 500 |
| C / sustained-mixed-activity / 500 / round-robin / 75 | 125 / 1187 / 0 | 47.497 / 61.010 / 63.118 | 0.019 / 2.976 / 15.932 / 17.867 / 19.130 | 3014.489 / 6037 | 0 / 4899 | 1 / 1 | 1734 / 42059496 / 270802944 | 37.407 / 500 |
| C / sustained-mixed-activity / 500 / seeded / 75 | 125 / 1187 / 0 | 49.100 / 61.371 / 64.408 | 0.019 / 3.246 / 16.018 / 18.739 / 21.262 | 3014.518 / 6039 | 0 / 4907 | 1 / 1 | 1876 / 60283912 / 271355904 | 22.902 / 500 |
| C / sustained-mixed-activity / 500 / round-robin / 50 | 251 / 875 / 0 | 46.717 / 60.541 / 62.434 | 0.022 / 3.421 / 15.925 / 17.797 / 20.071 | 3015.449 / 6035 | 0 / 4908 | 1 / 1 | 2094 / 67737064 / 269291520 | 7.635 / 500 |
| C / sustained-mixed-activity / 500 / seeded / 50 | 249 / 875 / 0 | 48.075 / 61.803 / 66.323 | 0.019 / 3.549 / 15.995 / 18.424 / 20.746 | 3013.305 / 6068 | 0 / 4875 | 1 / 1 | 1407 / 44548616 / 270385152 | 6.462 / 500 |
| C / sustained-mixed-activity / 500 / round-robin / 25 | 375 / 562 / 0 | 46.622 / 60.527 / 63.321 | 0.021 / 3.653 / 15.932 / 17.595 / 20.016 | 3012.396 / 6054 | 0 / 4890 | 1 / 1 | 1796 / 56626968 / 270278656 | 43.301 / 500 |
| C / sustained-mixed-activity / 500 / seeded / 25 | 374 / 562 / 0 | 47.253 / 62.304 / 67.663 | 0.018 / 3.805 / 16.020 / 19.250 / 24.839 | 3015.937 / 6064 | 0 / 4883 | 1 / 1 | 2015 / 57931416 / 276176896 | 24.768 / 500 |
| C / sustained-mixed-activity / 1000 / round-robin / 100 | 0 / 11985 / 13 | 48.195 / 60.237 / 68.344 | 0.011 / 0.090 / 15.677 / 16.991 / 39.867 | 6001.817 / 6002 | 0 / 1947 | 1 / 1 | 13984 / 261759240 / 476028928 | 14.233 / 1000 |
| C / sustained-mixed-activity / 1000 / seeded / 100 | 0 / 11992 / 7 | 50.184 / 64.446 / 72.711 | 0.012 / 0.079 / 15.613 / 16.637 / 31.802 | 3022.080 / 3065 | 0 / 4611 | 1 / 1 | 14610 / 328308600 / 771579904 | 7.911 / 1000 |
| C / sustained-mixed-activity / 1000 / round-robin / 90 | 550 / 10844 / 6 | 50.134 / 62.485 / 71.348 | 0.012 / 0.103 / 15.662 / 16.865 / 35.878 | 6006.681 / 6078 | 0 / 1944 | 1 / 1 | 13376 / 308027304 / 827367424 | 15.405 / 1000 |
| C / sustained-mixed-activity / 1000 / seeded / 90 | 550 / 10847 / 0 | 51.360 / 64.029 / 70.106 | 0.012 / 0.094 / 15.556 / 16.594 / 24.409 | 3019.091 / 6074 | 0 / 1912 | 1 / 1 | 13515 / 383979976 / 833634304 | 15.330 / 1000 |
| C / sustained-mixed-activity / 1000 / round-robin / 75 | 1374 / 9116 / 7 | 50.297 / 61.961 / 78.199 | 0.002 / 0.109 / 15.680 / 17.193 / 46.363 | 6008.892 / 11995 | 0 / 1953 | 1 / 1 | 13422 / 280008736 / 823668736 | 28.101 / 1000 |
| C / sustained-mixed-activity / 1000 / seeded / 75 | 1372 / 9117 / 10 | 51.947 / 67.409 / 80.442 | 0.002 / 0.113 / 15.471 / 16.559 / 33.008 | 6010.857 / 12003 | 0 / 1958 | 1 / 1 | 15610 / 285047808 / 967073792 | 50.501 / 1000 |
| C / sustained-mixed-activity / 1000 / round-robin / 25 | 4120 / 3367 / 10 | 50.868 / 60.879 / 95.393 | 0.002 / 0.111 / 15.640 / 17.071 / 27.688 | 5994.491 / 9092 | 0 / 1857 | 1 / 1 | 13375 / 426661848 / 1026142208 | 12.646 / 1000 |
| C / sustained-mixed-activity / 1000 / seeded / 25 | 4118 / 3372 / 9 | 51.081 / 62.051 / 78.749 | 0.002 / 0.099 / 15.697 / 17.156 / 27.286 | 6008.113 / 12006 | 0 / 1947 | 1 / 1 | 13563 / 392928160 / 1440038912 | 13.229 / 1000 |
| C / sustained-mixed-activity / 1000 / seeded / 50 | 2750 / 6250 / 0 | 51.352 / 62.697 / 72.026 | 0.011 / 0.102 / 15.581 / 16.674 / 24.312 | 3018.106 / 6057 | 0 / 4879 | 1 / 1 | 15140 / 273830984 / 596639744 | 52.954 / 1000 |
| C / mixed-cross-room-fairness / 1000 / round-robin / 50 | 2747 / 7743 / 9 | 52.473 / 61.996 / 70.900 | 0.002 / 0.102 / 15.249 / 15.912 / 33.551 | 6006.568 / 12003 | 0 / 1939 | 5 / 4 | 16016 / 341648336 / 543805440 | 40.044 / 1125 |
| C / mixed-cross-room-fairness / 1000 / seeded / 50 | 2748 / 7742 / 9 | 52.200 / 60.906 / 73.106 | 0.002 / 0.091 / 15.310 / 16.158 / 30.995 | 6004.799 / 12002 | 0 / 1950 | 4 / 4 | 14437 / 385878880 / 740364288 | 12.112 / 1125 |
| C / mixed-security-invalidation / 1000 / seeded / 50 | 2729 / 6218 / 52 | 51.025 / 67.001 / 99.332 | 0.002 / 0.102 / 15.505 / 16.811 / 37.086 | 6012.277 / 12009 | 0 / 1940 | 1 / 1 | 15141 / 325972848 / 551940096 | 44.890 / 1000 |
| C / original-mixed-reproduction / 1000 / round-robin / 50 | 500 / 1750 / 0 | 51.900 / 85.786 / 129.915 | 0.012 / 0.127 / 15.337 / 17.247 / 33.286 | 3031.163 / 9035 | 0 / 1892 | 1 / 1 | 4875 / 73052120 / 347127808 | 40.362 / 1000 |

### Bounded live capture and separate strict replay

| Implementation / scenario / size / order / share | Captured / replayed / maximum records | Capture overflow / capture errors / replay errors | Collector setup ms / CPU ms | Model after native cleanup ms / CPU ms | Model heap before→after / RSS before→after bytes |
| --- | --- | --- | --- | --- | --- |
| 992 baseline/sustained-mixed-activity/50/round-robin/50 | 7646 / 7646 / 54200 | 0 / 0 / 0 | 1.185 / 15 | 107.643 / 188 | 13330144→14557456 / 103092224→106242048 |
| 992 baseline/sustained-mixed-activity/50/seeded/50 | 7646 / 7646 / 54200 | 0 / 0 / 0 | 0.872 / 0 | 117.346 / 125 | 17014008→16353000 / 117252096→119922688 |
| 992 baseline/sustained-mixed-activity/100/round-robin/50 | 15447 / 15447 / 99400 | 0 / 0 / 0 | 2.241 / 0 | 231.047 / 297 | 29133328→32033008 / 132882432→140382208 |
| 992 baseline/sustained-mixed-activity/100/seeded/50 | 15447 / 15447 / 99400 | 0 / 0 / 0 | 1.287 / 0 | 235.005 / 280 | 39320592→39870936 / 161329152→178892800 |
| 992 baseline/sustained-mixed-activity/250/round-robin/50 | 41775 / 41775 / 235000 | 0 / 0 / 0 | 3.212 / 0 | 810.494 / 1031 | 31176312→67808536 / 182906880→255311872 |
| 992 baseline/sustained-mixed-activity/250/seeded/50 | 43259 / 43259 / 235000 | 0 / 0 / 0 | 2.945 / 15 | 932.195 / 1187 | 53776400→56064576 / 254435328→256569344 |
| 992 baseline/sustained-mixed-activity/500/round-robin/50 | 71634 / 71634 / 461000 | 0 / 0 / 0 | 6.060 / 16 | 2140.900 / 2250 | 63870808→92581968 / 263405568→275619840 |
| 992 baseline/sustained-mixed-activity/500/seeded/50 | 70534 / 70534 / 461000 | 0 / 0 / 0 | 5.262 / 0 | 2053.639 / 2219 | 57081768→45319408 / 272887808→279293952 |
| 992 baseline/sustained-mixed-activity/1000/round-robin/50 | 287467 / 287467 / 2000000 | 0 / 0 / 0 | 13.135 / 15 | 35076.669 / 38016 | 140014240→648729960 / 339075072→939487232 |
| 992 baseline/sustained-mixed-activity/1000/seeded/50 | 396977 / 396977 / 2000000 | 0 / 0 / 0 | 12.794 / 15 | 32727.896 / 34766 | 154699184→651085816 / 929763328→1040175104 |
| 992 baseline/mixed-cross-room-fairness/1000/round-robin/50 | 319071 / 319071 / 2000000 | 0 / 0 / 0 | 12.624 / 15 | 30253.783 / 33047 | 175930480→221192960 / 324771840→920432640 |
| 992 baseline/mixed-security-invalidation/1000/round-robin/50 | 267993 / 267993 / 2000000 | 0 / 0 / 0 | 10.966 / 15 | 30047.115 / 32968 | 140192944→901156432 / 303337472→1135280128 |
| 992 baseline/original-mixed-reproduction/1000/round-robin/50 | 77206 / 77206 / 913000 | 0 / 0 / 0 | 25.979 / 32 | 8678.284 / 10016 | 77646384→128426992 / 226889728→567173120 |
| C/sustained-mixed-activity/1000/round-robin/50 | 685394 / 685394 / 2000000 | 0 / 0 / 0 | 10.846 / 78 | 31437.661 / 33735 | 381731712→464390176 / 560652288→667025408 |
| C/mixed-security-invalidation/1000/round-robin/50 | 635100 / 635100 / 2000000 | 0 / 0 / 0 | 11.849 / 0 | 33796.930 / 36360 | 455923440→591253504 / 619671552→761425920 |
| C/mixed-start-stop-refresh/1000/round-robin/100 | 243221 / 243221 / 1216000 | 0 / 0 / 0 | 15.291 / 15 | 11189.145 / 11813 | 174095688→241046912 / 333058048→448425984 |
| C/sustained-mixed-activity/50/round-robin/100 | 7599 / 7599 / 54200 | 0 / 0 / 0 | 1.561 / 0 | 141.861 / 187 | 17172776→22919720 / 104394752→124121088 |
| C/sustained-mixed-activity/50/seeded/100 | 7647 / 7647 / 54200 | 0 / 0 / 0 | 1.210 / 0 | 111.640 / 156 | 19247840→31708744 / 125140992→126025728 |
| C/sustained-mixed-activity/50/round-robin/90 | 7648 / 7648 / 54200 | 0 / 0 / 0 | 0.806 / 0 | 127.732 / 172 | 16670432→17937720 / 100352000→109846528 |
| C/sustained-mixed-activity/50/seeded/90 | 7647 / 7647 / 54200 | 0 / 0 / 0 | 0.828 / 0 | 191.273 / 343 | 17248792→16114032 / 116547584→127156224 |
| C/sustained-mixed-activity/50/round-robin/75 | 7599 / 7599 / 54200 | 0 / 0 / 0 | 0.741 / 0 | 113.480 / 125 | 18849064→16612440 / 127950848→127799296 |
| C/sustained-mixed-activity/50/seeded/75 | 7646 / 7646 / 54200 | 0 / 0 / 0 | 0.945 / 0 | 298.015 / 234 | 16147352→16102248 / 138985472→161984512 |
| C/sustained-mixed-activity/50/round-robin/50 | 7598 / 7598 / 54200 | 0 / 0 / 0 | 2.095 / 0 | 110.973 / 156 | 17006416→15035672 / 161972224→161697792 |
| C/sustained-mixed-activity/50/seeded/50 | 7647 / 7647 / 54200 | 0 / 0 / 0 | 0.768 / 0 | 109.275 / 156 | 15798984→46335168 / 161681408→162107392 |
| C/sustained-mixed-activity/50/round-robin/25 | 7647 / 7647 / 54200 | 0 / 0 / 0 | 0.894 / 16 | 121.065 / 125 | 15590824→16375992 / 162222080→161513472 |
| C/sustained-mixed-activity/50/seeded/25 | 7646 / 7646 / 54200 | 0 / 0 / 0 | 0.816 / 0 | 102.160 / 109 | 13106832→40244736 / 164904960→197763072 |
| C/sustained-mixed-activity/100/round-robin/100 | 15346 / 15346 / 99400 | 0 / 0 / 0 | 1.384 / 0 | 256.531 / 360 | 26115720→55882200 / 221769728→234790912 |
| C/sustained-mixed-activity/100/seeded/100 | 15446 / 15446 / 99400 | 0 / 0 / 0 | 1.962 / 0 | 244.896 / 312 | 24558504→54373968 / 235868160→238088192 |
| C/sustained-mixed-activity/100/round-robin/90 | 15448 / 15448 / 99400 | 0 / 0 / 0 | 1.622 / 0 | 231.369 / 312 | 27091600→63682816 / 235139072→234950656 |
| C/sustained-mixed-activity/100/seeded/90 | 15447 / 15447 / 99400 | 0 / 0 / 0 | 1.275 / 0 | 254.334 / 282 | 23724576→58535960 / 237125632→236011520 |
| C/sustained-mixed-activity/100/round-robin/75 | 15448 / 15448 / 99400 | 0 / 0 / 0 | 1.307 / 0 | 248.044 / 312 | 23531584→57270232 / 235302912→235372544 |
| C/sustained-mixed-activity/100/seeded/75 | 15346 / 15346 / 99400 | 0 / 0 / 0 | 1.245 / 0 | 237.826 / 328 | 21994456→59611736 / 236310528→236441600 |
| C/sustained-mixed-activity/100/round-robin/50 | 15348 / 15348 / 99400 | 0 / 0 / 0 | 1.446 / 0 | 251.158 / 359 | 20304040→55664936 / 236605440→237236224 |
| C/sustained-mixed-activity/100/seeded/50 | 15347 / 15347 / 99400 | 0 / 0 / 0 | 1.342 / 0 | 227.188 / 328 | 19057696→52027912 / 236396544→235585536 |
| C/sustained-mixed-activity/100/round-robin/25 | 15446 / 15446 / 99400 | 0 / 0 / 0 | 1.377 / 0 | 235.146 / 391 | 62071440→33726728 / 237711360→235724800 |
| C/sustained-mixed-activity/100/seeded/25 | 15447 / 15447 / 99400 | 0 / 0 / 0 | 1.381 / 0 | 278.466 / 344 | 61760456→29024928 / 236855296→238718976 |
| C/sustained-mixed-activity/250/round-robin/100 | 42908 / 42908 / 235000 | 0 / 0 / 0 | 3.178 / 0 | 798.262 / 953 | 49809640→35301224 / 241692672→245936128 |
| C/sustained-mixed-activity/250/seeded/100 | 43158 / 43158 / 235000 | 0 / 0 / 0 | 3.212 / 0 | 763.667 / 953 | 43304680→31234792 / 247709696→251330560 |
| C/sustained-mixed-activity/250/round-robin/90 | 42908 / 42908 / 235000 | 0 / 0 / 0 | 2.741 / 0 | 842.044 / 1032 | 43510496→47696728 / 250093568→250662912 |
| C/sustained-mixed-activity/250/seeded/90 | 43409 / 43409 / 235000 | 0 / 0 / 0 | 2.759 / 0 | 816.555 / 1124 | 68804224→60530240 / 251543552→254672896 |
| C/sustained-mixed-activity/250/round-robin/75 | 43158 / 43158 / 235000 | 0 / 0 / 0 | 3.151 / 0 | 807.562 / 875 | 64792632→56979880 / 250212352→255328256 |
| C/sustained-mixed-activity/250/seeded/75 | 43409 / 43409 / 235000 | 0 / 0 / 0 | 3.251 / 0 | 796.070 / 985 | 72776896→66004600 / 250990592→256270336 |
| C/sustained-mixed-activity/250/round-robin/50 | 42661 / 42661 / 235000 | 0 / 0 / 0 | 3.804 / 0 | 902.200 / 1063 | 37745072→95260144 / 248799232→255852544 |
| C/sustained-mixed-activity/250/seeded/50 | 43408 / 43408 / 235000 | 0 / 0 / 0 | 3.614 / 0 | 801.583 / 954 | 65566432→60691320 / 254394368→255860736 |
| C/sustained-mixed-activity/250/round-robin/25 | 42656 / 42656 / 235000 | 0 / 0 / 0 | 3.327 / 78 | 770.629 / 937 | 44971992→33199968 / 252309504→254169088 |
| C/sustained-mixed-activity/250/seeded/25 | 43158 / 43158 / 235000 | 0 / 0 / 0 | 3.379 / 0 | 788.477 / 906 | 51403192→43019776 / 250953728→252751872 |
| C/sustained-mixed-activity/500/round-robin/100 | 89160 / 89160 / 461000 | 0 / 0 / 0 | 5.793 / 16 | 2200.799 / 2297 | 87610152→61983480 / 264019968→269385728 |
| C/sustained-mixed-activity/500/seeded/100 | 59657 / 59657 / 461000 | 0 / 0 / 0 | 5.723 / 0 | 1768.688 / 1921 | 84823128→86133032 / 266940416→271876096 |
| C/sustained-mixed-activity/500/round-robin/90 | 89158 / 89158 / 461000 | 0 / 0 / 0 | 5.689 / 0 | 2387.226 / 2469 | 95203920→111284400 / 266133504→275456000 |
| C/sustained-mixed-activity/500/seeded/90 | 89660 / 89660 / 461000 | 0 / 0 / 0 | 6.807 / 0 | 2324.475 / 2469 | 86948808→108059824 / 269836288→278032384 |
| C/sustained-mixed-activity/500/round-robin/75 | 91661 / 91661 / 461000 | 0 / 0 / 0 | 5.377 / 0 | 2295.521 / 2562 | 60682696→59232200 / 270807040→280322048 |
| C/sustained-mixed-activity/500/seeded/75 | 89161 / 89161 / 461000 | 0 / 0 / 0 | 5.781 / 15 | 2356.187 / 2579 | 78854352→101933304 / 271355904→279212032 |
| C/sustained-mixed-activity/500/round-robin/50 | 93163 / 93163 / 461000 | 0 / 0 / 0 | 5.156 / 16 | 2600.882 / 2859 | 86218840→62407664 / 269475840→278487040 |
| C/sustained-mixed-activity/500/seeded/50 | 90659 / 90659 / 461000 | 0 / 0 / 0 | 5.613 / 0 | 2300.373 / 2594 | 63062272→54705600 / 270430208→278413312 |
| C/sustained-mixed-activity/500/round-robin/25 | 92570 / 92570 / 461000 | 0 / 0 / 0 | 6.083 / 0 | 2236.694 / 2501 | 75663008→116203768 / 270278656→278695936 |
| C/sustained-mixed-activity/500/seeded/25 | 91657 / 91657 / 461000 | 0 / 0 / 0 | 5.830 / 0 | 2560.956 / 2766 | 76451320→111443928 / 276176896→280805376 |
| C/sustained-mixed-activity/1000/round-robin/100 | 706636 / 706636 / 2000000 | 0 / 0 / 0 | 10.836 / 16 | 31682.187 / 32547 | 288622848→474843520 / 476295168→667635712 |
| C/sustained-mixed-activity/1000/seeded/100 | 748643 / 748643 / 2000000 | 0 / 0 / 0 | 10.787 / 78 | 32765.071 / 33843 | 348486288→566459024 / 771579904→812077056 |
| C/sustained-mixed-activity/1000/round-robin/90 | 732689 / 732689 / 2000000 | 0 / 0 / 0 | 11.572 / 15 | 33453.503 / 35453 | 334388056→435268592 / 827715584→848564224 |
| C/sustained-mixed-activity/1000/seeded/90 | 731227 / 731227 / 2000000 | 0 / 0 / 0 | 10.829 / 16 | 32895.201 / 34813 | 409623936→447815752 / 833634304→848244736 |
| C/sustained-mixed-activity/1000/round-robin/75 | 713880 / 713880 / 2000000 | 0 / 0 / 0 | 11.449 / 16 | 33231.162 / 34281 | 306703344→668499392 / 824020992→872169472 |
| C/sustained-mixed-activity/1000/seeded/75 | 750446 / 750446 / 2000000 | 0 / 0 / 0 | 11.664 / 15 | 36800.343 / 38077 | 313445144→708988760 / 967241728→1011781632 |
| C/sustained-mixed-activity/1000/round-robin/25 | 714493 / 714493 / 2000000 | 0 / 0 / 0 | 11.127 / 16 | 34484.105 / 37109 | 452445056→538477472 / 1026179072→1448497152 |
| C/sustained-mixed-activity/1000/seeded/25 | 765679 / 765679 / 2000000 | 0 / 0 / 0 | 12.205 / 15 | 34376.789 / 35360 | 418981288→768852728 / 1440231424→1486856192 |
| C/sustained-mixed-activity/1000/seeded/50 | 768955 / 768955 / 2000000 | 0 / 0 / 0 | 11.490 / 16 | 36265.795 / 38345 | 304502040→437144480 / 596738048→738885632 |
| C/mixed-cross-room-fairness/1000/round-robin/50 | 793019 / 793019 / 2000000 | 0 / 0 / 0 | 12.799 / 16 | 35507.040 / 36827 | 371465880→489958336 / 544813056→762974208 |
| C/mixed-cross-room-fairness/1000/seeded/50 | 809005 / 809005 / 2000000 | 0 / 0 / 0 | 11.983 / 16 | 35730.071 / 36579 | 412555888→763999256 / 740515840→948547584 |
| C/mixed-security-invalidation/1000/seeded/50 | 731636 / 731636 / 2000000 | 0 / 0 / 0 | 11.346 / 78 | 34584.883 / 36984 | 355529224→412853608 / 552214528→1166086144 |
| C/original-mixed-reproduction/1000/round-robin/50 | 181163 / 181163 / 913000 | 0 / 0 / 0 | 14.053 / 16 | 9945.911 / 10703 | 97401776→197729560 / 347168768→413425664 |

All recorder/error gates pass. The sealed trace remains private to the fixture, is replayed exactly once in insertion order, and is disposed after metrics; result artifacts contain counters rather than retaining every packet. The default descriptor clone and typed frame snapshot detach original mutable objects. Timing and capacity limits are explicit and overflow invalidates a window instead of dropping input.

### Preserved unqualified native attempts and profile diagnostics

| Unqualified file / scenario / functional result | Accepted / stops / rejected | Starved / max required delay / expired gap ms | Max sync / input lag / continuing source gap ms | Observer failures / problems |
| --- | --- | --- | --- | --- |
| oracle-profile-v2-original-fixed.json / original-mixed-reproduction / FAIL | 1535 / 384 / 0 | 1000 / 8988.348 / 4124 | 318.093 / 4332.985 / 7138.226 | — / 1000 eligible viewers lacked an unexpired nonempty frame during ongoing activity; A legitimate required update exceeded the one-second target during input; Native input driver failed its bounded catch-up allowance; Input driver let an activity lease lapse |
| oracle-profile-v3-original.json / original-mixed-reproduction / PASS | 2999 / 750 / 0 | 0 / 701.578 / 0 | 69.052 / 73.008 / 3044.855 | 0 /  |
| qualify-mixed-1000-v1.json / sustained-mixed-activity / FAIL | 5214 / 1306 / 72 | 1000 / 36302.116 / 31343 | 926.318 / 19638.469 / 14034.446 | — / 1000 eligible viewers lacked an unexpired nonempty frame during ongoing activity; 461 viewers received no fresh activity frame before input stopped; Some viewers requiring a legitimate deadline renewal received none during input; A legitimate required update exceeded the one-second target during input; Native input driver failed its bounded catch-up allowance; Input driver let an activity lease lapse |
| qualify-mixed-1000-v2.json / sustained-mixed-activity / FAIL | 5631 / 1408 / 24 | 1000 / 36133.101 / 31176 | 1825.945 / 19530.024 / 16071.194 | — / 1000 eligible viewers lacked an unexpired nonempty frame during ongoing activity; A legitimate required update exceeded the one-second target during input; Native input driver failed its bounded catch-up allowance; Input driver let an activity lease lapse |
| qualify-mixed-1000-v3.json / sustained-mixed-activity / FAIL | 11990 / 2998 / 7 | 814 / 1488.966 / 0 | 157.837 / 157.426 / 5998.376 | 0 / 814 eligible viewers lacked an unexpired nonempty frame during ongoing activity; A legitimate required update exceeded the one-second target during input |

The first v1 qualifier exceeded the eight-second continuing-source budget after the independent oracle repeatedly walked historical facts and rebuilt/sorted cohort populations in synchronous emit validation. Its roughly 926ms callback and 19.6s producer lag fail the measurement prerequisites. Zero unsafe/duplicate frames and zero stop-abandoned passes do not make that window passing delivery evidence. The v2 attempt also failed input cadence. The v3 run kept legitimate input cadence and served all 1,000 viewers without expiry gaps, observer errors or stop abandonment, but 814 viewers exceeded the one-second objective (maximum 1,488.966ms; inline callback about 157.8ms). That is a missed timing objective, not a cadence explanation. A later CPU profile identified repeated reconciled full-source rebuilds as the main observer cost. Profile instrumentation is diagnostic even when functional gates pass, and is excluded from normal performance comparisons. Frontier/index changes retain source activation identity, strict names/count/deadline safety and pending-age contracts. The final bounded capture/replay design separately measures validation overhead without altering original delivery timestamps.

Original commands, artifacts, helper source hashes and failed logs are preserved. Exact obsolete helper bytes with SHA beginning `0409d499` were not archived before replacement. Two bounded nonrecursive TSX-cache checks could not recover them because the matching map has `sourcesContent:null`; both recovery reports explicitly say UNAVAILABLE. This provenance limitation applies only to the unqualified prototype, not the fully archived accepted source versions. No later security/legacy command ran in the stopped v1 qualifier invocation.

### Finite preservation comparison

All 112 finite scenario/size records passed for both 992 and C, using the same harness. At 500 fully active accounts: original 2260.211ms → reviewed 992 7.351ms → C 7.203ms. Processing improvement versus original is 99.681%; retained projection bytes 16686110 → 45500, a 99.727% reduction. Retained projection bytes measure bounded strings, not total V8 heap.

| Accounts | 992 median ms | C median ms | C change ms / % | 992 / C maximum callback ms | C retained projection bytes |
| --- | --- | --- | --- | --- | --- |
| 50 | 0.964 | 0.967 | 0.003 / 0.301 | 0.838 / 0.528 | 4450 |
| 100 | 1.369 | 1.368 | -0.001 / -0.058 | 0.745 / 1.217 | 8900 |
| 250 | 3.355 | 6.537 | 3.182 / 94.858 | 1.618 / 2.787 | 22750 |
| 500 | 7.351 | 7.203 | -0.148 / -2.017 | 5.004 / 3.586 | 45500 |
| 1000 | 13.784 | 13.939 | 0.155 / 1.124 | 12.071 / 5.724 | 91000 |

The 250-account finite median increased from 3.355ms to 6.537ms (3.182ms; 94.858%). The no-stop path adds exact-activity identity checks and one captured-fact Map entry per source; lazy stop reconciliation does not run. This is intentional O(S) work/storage that the existing counters do not separately time. All six raw samples perform the same four turns, two yields, 250 validations/normalizations, four sort counters, 500 viewer calculations, 250 measured outgoing frames and two completed passes, with two heartbeat samples. Both synchronous callback duration and observed event-loop delay increase, so extra scheduler/yield counts alone do not explain the difference. CPU samples quantize to 0 or 16ms and cannot isolate a few milliseconds. Retained projection bytes remain 22,750 and retained heap delta stays near 129KB; candidate transient heap rises by about 20KB. The specific runtime or operating-system cause is not isolated by these records. This observed relative regression remains a timing limitation; the five-size table does not imply no regression at every size. The required 500-account original-baseline improvement remains above 90%. Any diagnostic follow-up is separately reported and does not replace these original samples.

| 250-account implementation / sample | Wall / CPU ms | Max callback / event-loop delay ms | First frame ms | Turns / yields / validations / normalizations / sorts / viewer calculations | Measured outgoing / completed passes / heartbeats | Transient / retained heap delta bytes |
| --- | --- | --- | --- | --- | --- | --- |
| 992/1 | 3.293 / 0 | 1.435 / 2.524 | 2.386 | 4 / 2 / 250 / 250 / 4 / 500 | 250 / 2 / 2 | 1523384 / 128984 |
| 992/2 | 4.040 / 0 | 1.618 / 3.227 | 3.087 | 4 / 2 / 250 / 250 / 4 / 500 | 250 / 2 / 2 | 1525296 / 129376 |
| 992/3 | 3.355 / 0 | 1.361 / 2.505 | 2.373 | 4 / 2 / 250 / 250 / 4 / 500 | 250 / 2 / 2 | 1523992 / 128872 |
| C/1 | 5.937 / 0 | 2.359 / 4.348 | 4.141 | 4 / 2 / 250 / 250 / 4 / 500 | 250 / 2 / 2 | 1542968 / 128640 |
| C/2 | 6.537 / 0 | 2.413 / 4.888 | 4.664 | 4 / 2 / 250 / 250 / 4 / 500 | 250 / 2 / 2 | 1543800 / 128936 |
| C/3 | 6.904 / 16 | 2.787 / 5.093 | 4.859 | 4 / 2 / 250 / 250 / 4 / 500 | 250 / 2 / 2 | 1543704 / 128936 |

### Separate investigation of the 250-account result

A new isolated paired command uses the unchanged finite harness/runtime on the same hardware, only the fully-active scenario at 250 and 500 accounts, one warmup and seven measured samples per size. It passes correctness and zero-resource cleanup for both versions. These samples are not pooled with the original all-scenarios run or substituted for its reported regression.

| Accounts | 992 seven-sample median ms | C seven-sample median ms | Change % | 992 sample durations ms | C sample durations ms |
| --- | --- | --- | --- | --- | --- |
| 250 | 4.312 | 3.703 | -14.125 | 4.312, 4.801, 3.679, 4.277, 5.013, 3.727, 4.430 | 4.117, 3.845, 3.578, 3.703, 3.541, 3.537, 4.180 |
| 500 | 7.102 | 7.052 | -0.701 | 7.557, 7.065, 7.503, 7.102, 6.928, 7.149, 7.071 | 7.153, 7.052, 6.619, 6.923, 6.641, 7.351, 7.198 |

The initial relative slowdown was not reproduced by this isolated paired workload; its specific first-run cause remains unisolated. It is not evidence for an unconditional absence of performance regressions. The orchestration parent alone was suspended to create this investigation gap; the native child completed normally at 2026-12-19T07:36:23.023Z before the diagnostic commands began. The parent resumed at 2026-12-19T07:38:18.5134473Z. Original native phase timestamps remain unchanged, while its wrapper wall duration includes the parent hold (see full-v4-parent-pause/resume.json). No source or acceptance threshold changed.

### Cross-room fairness and timing qualifications

Both mixed cross-room orders serve all 1,125 required viewers across the busy 1,000-account room and 10/25/40/50 peers, with no room waiting for quiet. Their maximum required delays are 351.477ms (round-robin), 227.375ms (seeded). Per-room progress, input gaps and fixed concurrency/queue diagnostics remain in raw artifacts.

| Order / room accounts | Required / served / starved | Maximum delivered delay ms | Input operations / maximum input gap ms |
| --- | --- | --- | --- |
| round-robin / 1000 | 1000 / 1000 / 0 | 238.711 | 11996 / 33.551 |
| round-robin / 10 | 10 / 10 / 0 | 59.896 | 120 / 313.744 |
| round-robin / 25 | 25 / 25 / 0 | 57.927 | 300 / 134.015 |
| round-robin / 40 | 40 / 40 / 0 | 60.456 | 480 / 92.298 |
| round-robin / 50 | 50 / 50 / 0 | 58.827 | 600 / 77.643 |
| seeded / 1000 | 1000 / 1000 / 0 | 227.375 | 11997 / 34.084 |
| seeded / 10 | 10 / 10 / 0 | 49.193 | 120 / 970.493 |
| seeded / 25 | 25 / 25 / 0 | 48.740 | 300 / 422.878 |
| seeded / 40 | 40 / 40 / 0 | 55.875 | 480 / 371.785 |
| seeded / 50 | 50 / 50 / 0 | 55.767 | 600 / 266.383 |

| Scenario / accounts / share / pattern | Max scheduler callback / whole driver input ms | Callback category peaks ms | Required delay / expired gap ms |
| --- | --- | --- | --- |
| sustained-mixed-activity/1000/50/round-robin | 22.104 / 1.491 | {"stop":0.19750000000021828,"input":0.6827000000002954,"timer":22.10400000000118,"typingImmediate":10.956899999997404,"observation":0.15350000000034925,"authoritySnapshot":0.34209999999984575} | 301.838 / 0 |
| sustained-mixed-activity/1000/100/round-robin | 20.987 / 5.477 | {"input":4.5052999999998065,"timer":20.9871000000021,"typingImmediate":11.286199999998644,"observation":0.5786999999982072,"authoritySnapshot":0.34939999999915017} | 92.440 / 0 |
| sustained-mixed-activity/1000/75/round-robin | 34.139 / 14.249 | {"stop":0.7473000000463799,"input":13.825100000016391,"timer":14.755499999970198,"typingImmediate":34.13949999999022,"observation":0.16169999999692664,"authoritySnapshot":0.14309999998658895} | 282.947 / 0 |
| sustained-mixed-activity/1000/75/seeded | 29.848 / 2.809 | {"input":1.5212000000174157,"stop":2.494299999962095,"timer":29.848200000007637,"observation":0.11559999996097758,"typingImmediate":11.335900000005495,"authoritySnapshot":0.3862000000081025} | 167.840 / 0 |
| mixed-cross-room-fairness/1000/50/round-robin | 20.368 / 1.413 | {"stop":0.27800000000206637,"input":1.1866999999983818,"timer":20.368200000000797,"typingImmediate":8.665399999998044,"observation":0.14120000000184518,"authoritySnapshot":0.47699999999895226} | 351.477 / 0 |
| mixed-cross-room-fairness/1000/50/seeded | 22.262 / 1.263 | {"input":0.3721999999979744,"stop":0.49659999999857973,"timer":22.262000000002445,"observation":0.10690000001341105,"typingImmediate":8.463900000002468,"authoritySnapshot":3.1256999999895925} | 227.375 / 0 |
| mixed-security-invalidation/1000/50/seeded | 21.319 / 6.999 | {"stop":0.21309999999994034,"input":0.506600000000617,"timer":21.319100000000617,"typingImmediate":11.772899999999936,"observation":0.11019999999916763,"securitySnapshot":0.2986000000000786,"authoritySnapshot":0.33320000000094296,"blockSnapshot":0.2878000000000611} | 199.737 / 0 |
| original-mixed-reproduction/1000/50/round-robin | 23.835 / 5.510 | {"stop":1.7502000000004045,"input":4.804599999999482,"timer":16.499499999999898,"typingImmediate":23.835299999998824,"observation":0.30429999999978463} | 174.846 / 0 |

8 selected windows exceed the 20ms synchronous callback target; the maximum is 34.139ms. No selected current synchronous callback exceeds 50ms. The maximum event-loop delay is separately 71.827ms; it is not a synchronous batch duration. If a callback exceeds 50ms, its callback categories and simultaneous delivery/expiry fields above are the available investigation; without a trace, an exact GC/OS/JIT cause is not established. No rerun is used to erase an outlier. Controlled local measurements do not establish production capacity or cross-replica delivery.

The retained global `scalarOracleAndLatestFrameObserverIncludedInCpu` flag belongs to the older online scalar path. For these mixed windows, the explicit `observationExecution`, `captureMemoryDefinition`, collector and separate `modelReplay` records describe the actual phases; the flag does not include offline model CPU in live results.

## Validation ledger

All 16 required core command executions are qualified below. Four successful typechecks are retained from earlier C executions only because current TypeScript compiler input graphs prove the later changes are excluded from those projects. The final unit command independently passes 2317 tests with zero failures, skips or cancellations. Its transitive import graph covers all 167 top-level unit modules (1647 resolved modules); every non-vendor imported source hash matches. The current unit/lint/performance-type qualification captures the final benchmark modules, including bounded capture and replay. Product and browser results have their separate unchanged dependency hashes. Earlier producer/model changes retain their original archives, checks and failures; no earlier result is relabelled as a current execution.

| Command / record | Pass | Fail | Skip | Cancel | Exit | Wall seconds | Qualification |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `npm run build` / c-web-build | — | — | — | — | 0 | 13.127 | fresh C execution; frozen imported inputs verified |
| `npm run realtime:build` / c-realtime-build | — | — | — | — | 0 | 3.736 | fresh C execution; frozen imported inputs verified |
| `npm run chat:test:db` / c-chat-test-db | 347 | 0 | 0 | 0 | 0 | 183.562 | fresh C execution; frozen imported inputs verified |
| `npm run realtime:test:db` / c-realtime-test-db | 98 | 0 | 0 | 0 | 0 | 43.003 | fresh C execution; frozen imported inputs verified |
| `npm run chat:test:live` / c-chat-test-live | 12 | 0 | 0 | 0 | 0 | 64.952 | fresh C execution; frozen imported inputs verified |
| `npm run chat:test:occupancy` / c-chat-test-occupancy | 8 | 0 | 0 | 0 | 0 | 48.943 | fresh C execution; frozen imported inputs verified |
| `npm run chat:test:typing` / c-group-typing-1 | 12 | 0 | 0 | 0 | 0 | 113.249 | fresh C execution; frozen imported inputs verified |
| `npm run chat:test:typing` / c-group-typing-2 | 12 | 0 | 0 | 0 | 0 | 120.365 | fresh C execution; frozen imported inputs verified |
| `npm run chat:test:typing` / c-group-typing-3 | 12 | 0 | 0 | 0 | 0 | 119.686 | fresh C execution; frozen imported inputs verified |
| `npm test -- --test-concurrency=2` / c-unit-final-v3 | 2317 | 0 | 0 | 0 | 0 | 128.672 | fresh C execution; frozen imported inputs verified |
| `npm run lint` / c-lint-v3 | — | — | — | — | 0 | 79.619 | fresh C execution; frozen imported inputs verified |
| `npm run perf:typecheck` / c-perf-typecheck-v3 | — | — | — | — | 0 | 16.088 | fresh C execution; frozen imported inputs verified |
| `npm run messaging:typecheck` / c-messaging-typecheck | — | — | — | — | 0 | 36.097 | earlier C execution retained: compiled input graph unchanged |
| `npm run chat:typecheck` / c-chat-typecheck | — | — | — | — | 0 | 40.757 | earlier C execution retained: compiled input graph unchanged |
| `npm run realtime:client:typecheck` / c-realtime-client-typecheck | — | — | — | — | 0 | 31.208 | earlier C execution retained: compiled input graph unchanged |
| `npm run realtime:typecheck` / c-realtime-typecheck-v2 | — | — | — | — | 0 | 23.640 | earlier C execution retained: compiled input graph unchanged |

### Three consecutive complete browser executions

| Consecutive full typing run | Pass / fail / skip / cancel | Natural exit | Wall seconds | Cohorts / shutdown |
| --- | --- | --- | --- | --- |
| 1 | 12 / 0 / 0 / 0 | 0 | 113.249 | 3/10/25/50; two complete shutdown cycles; all counters clear |
| 2 | 12 / 0 / 0 / 0 | 0 | 120.365 | 3/10/25/50; two complete shutdown cycles; all counters clear |
| 3 | 12 / 0 / 0 / 0 | 0 | 119.686 | 3/10/25/50; two complete shutdown cycles; all counters clear |

All six realtime shutdown cycles completed with zero sockets, transports, typing sources/indexes/timers/work, occupancy resources, listener connections and dispatcher work. Workload assertions report zero unexpected history/participant requests, extra browser sockets, duplicate participants, hidden/draft disclosure, persistent typing writes or retained typing timers. Mixed real-message delivery preserves drafts and performs prompt stop/start correction. Private browser 19/19 evidence remains retained from the prior compatible implementation because no shared private messaging, transport/authentication dependency changed; affected private unit/SQL regressions run in the current required commands/CI.

### Other actual command executions and preserved failures

Every recorded automated validation/performance invocation under this ticket is listed below, including final performance invocations, driver follow-up checks, earlier attempts and expected baseline failures. Null test counts mean not a Node test command; benchmark per-scenario correctness/cleanup is reported in the performance tables.

| Executed record / command | Pass / fail / skip / cancel | Exit | Wall seconds | Classification |
| --- | --- | --- | --- | --- |
| c-docs-handover-v1 / `node dist/ts-chat-011c/write-handover.cjs --final` | not a Node test command | 0 | 0.407 | PASS; scoped/development/performance record retained |
| c-lint-v2 / `npm run lint` | not a Node test command | 0 | 70.115 | PASS; scoped/development/performance record retained |
| c-lint / `npm run lint` | not a Node test command | 0 | 87.245 | PASS; scoped/development/performance record retained |
| c-perf-typecheck-v2 / `npm run perf:typecheck` | not a Node test command | 0 | 17.198 | PASS; scoped/development/performance record retained |
| c-perf-typecheck / `npm run perf:typecheck` | not a Node test command | 0 | 21.041 | PASS; scoped/development/performance record retained |
| c-realtime-typecheck / `npm run realtime:typecheck` | not a Node test command | 0 | 30.359 | PASS; scoped/development/performance record retained |
| c-stop-privacy-expectation-v2 / `node --import tsx --test --test-name-pattern explicit stop during tests/realtime-room-typing-continuous-privacy.test.ts` | 1 / 0 / 0 / 0 | 0 | 0.721 | PASS; scoped/development/performance record retained |
| c-unit-final-v2 / `npm test -- --test-concurrency=2` | 2303 / 0 / 0 / 0 | 0 | 108.250 | PASS; scoped/development/performance record retained |
| c-unit-final / `npm test -- --test-concurrency=2` | 2301 / 1 / 0 / 0 | 1 | 129.242 | Failed/development result preserved; not substituted for final qualification |
| cross-driver-lint-v1 / `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing-continuous.ts` | not a Node test command | 0 | 3.986 | PASS; scoped/development/performance record retained |
| cross-driver-perf-type-v1 / `npm run perf:typecheck` | not a Node test command | 0 | 5.242 | PASS; scoped/development/performance record retained |
| exact-paired-after / `node --import tsx --test --test-reporter=tap dist/ts-chat-011c/exact-mixed-replay.ts` | 1 / 0 / 0 / 0 | 0 | 3.082 | PASS; scoped/development/performance record retained |
| exact-paired-before / `node --import tsx --test --test-reporter=tap dist/ts-chat-011c/exact-mixed-replay.ts` | 0 / 1 / 0 / 0 | 1 | 0.972 | Expected baseline functional reproduction |
| exact-paired-v2-after / `node --import tsx --test --test-reporter=tap dist/ts-chat-011c/exact-mixed-replay-v2.ts` | 1 / 0 / 0 / 0 | 0 | 3.459 | PASS; scoped/development/performance record retained |
| exact-paired-v2-before / `node --import tsx --test --test-reporter=tap dist/ts-chat-011c/exact-mixed-replay-v2.ts` | 0 / 1 / 0 / 0 | 1 | 1.063 | Expected baseline functional reproduction |
| finite-after-v4 / `npm run perf:chat-typing -- --module realtime/src/messaging/room-typing.ts --sizes 3,10,25,50,100,250,500,1000 --scenarios all --iterations 3 --warmup 1 --label finite-after-v4 --output dist/ts-chat-011c/finite-after-v4.json` | not a Node test command | 0 | 12.715 | PASS; scoped/development/performance record retained |
| finite-before-v4 / `npm run perf:chat-typing -- --module dist/ts-chat-011c/baseline/realtime/src/messaging/room-typing.ts --sizes 3,10,25,50,100,250,500,1000 --scenarios all --iterations 3 --warmup 1 --label finite-before-v4 --output dist/ts-chat-011c/finite-before-v4.json` | not a Node test command | 0 | 12.690 | PASS; scoped/development/performance record retained |
| finite-original-500-v4 / `npm run perf:chat-typing -- --module dist/ts-chat-011a/baseline/realtime/src/messaging/room-typing.ts --sizes 500 --scenarios fully-active --iterations 3 --warmup 1 --label finite-original-500-v4 --output dist/ts-chat-011c/finite-original-500-v4.json` | not a Node test command | 0 | 10.229 | PASS; scoped/development/performance record retained |
| finite-variance-after-v4 / `npm run perf:chat-typing -- --module realtime/src/messaging/room-typing.ts --sizes 250,500 --scenarios fully-active --iterations 7 --warmup 1 --label finite-variance-after-v4 --output dist/ts-chat-011c/finite-variance-after-v4.json` | not a Node test command | 0 | 1.041 | PASS; scoped/development/performance record retained |
| finite-variance-before-v4 / `npm run perf:chat-typing -- --module dist/ts-chat-011c/baseline/realtime/src/messaging/room-typing.ts --sizes 250,500 --scenarios fully-active --iterations 7 --warmup 1 --label finite-variance-before-v4 --output dist/ts-chat-011c/finite-variance-before-v4.json` | not a Node test command | 0 | 1.117 | PASS; scoped/development/performance record retained |
| native-cross-after-v4 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios mixed-cross-room-fairness --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern round-robin,seeded --label native-cross-after-v4 --output dist/ts-chat-011c/native-cross-after-v4.json` | not a Node test command | 0 | 162.274 | Selected current native evidence: PASS |
| native-cross-before-v4 / `npm run perf:chat-typing -- --continuous --module dist/ts-chat-011c/baseline/realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios mixed-cross-room-fairness --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern round-robin --label native-cross-before-v4 --output dist/ts-chat-011c/native-cross-before-v4.json` | not a Node test command | 1 | 73.881 | Selected reviewed-baseline comparison: functional failure retained; observer/cadence/cleanup gates pass |
| native-mixed-before-v4 / `npm run perf:chat-typing -- --continuous --module dist/ts-chat-011c/baseline/realtime/src/messaging/room-typing.ts --sizes 50,100,250,500,1000 --scenarios sustained-mixed-activity --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern round-robin,seeded --continuous-percent 50 --label native-mixed-before-v4 --output dist/ts-chat-011c/native-mixed-before-v4.json` | not a Node test command | 1 | 398.132 | Selected reviewed-baseline comparison: functional failure retained; observer/cadence/cleanup gates pass |
| native-mixed-half-seeded-after-v4 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios sustained-mixed-activity --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --continuous-percent 50 --activity-pattern seeded --label native-mixed-half-seeded-after-v4 --output dist/ts-chat-011c/native-mixed-half-seeded-after-v4.json` | not a Node test command | 0 | 82.239 | Selected current native evidence: PASS |
| native-mixed-primary-after-v4 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios sustained-mixed-activity --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern round-robin,seeded --continuous-percent 100,90,75,25 --label native-mixed-primary-after-v4 --output dist/ts-chat-011c/native-mixed-primary-after-v4.json` | not a Node test command | 0 | 629.706 | Selected current native evidence: PASS |
| native-mixed-small-after-v4 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 50,100,250,500 --scenarios sustained-mixed-activity --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern round-robin,seeded --continuous-percent 100,90,75,50,25 --label native-mixed-small-after-v4 --output dist/ts-chat-011c/native-mixed-small-after-v4.json` | not a Node test command | 0 | 642.838 | Selected current native evidence: PASS |
| native-original-before-v4 / `npm run perf:chat-typing -- --continuous --module dist/ts-chat-011c/baseline/realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios original-mixed-reproduction --iterations 1 --warmup 0 --primary-seconds 36 --activity-pattern round-robin,seeded --seed 0 --jitter-percent 0 --label native-original-before-v4 --output dist/ts-chat-011c/native-original-before-v4.json` | not a Node test command | 1 | 21.815 | Selected reviewed-baseline comparison: functional failure retained; observer/cadence/cleanup gates pass |
| native-security-before-v4 / `npm run perf:chat-typing -- --continuous --module dist/ts-chat-011c/baseline/realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios mixed-security-invalidation --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern round-robin --label native-security-before-v4 --output dist/ts-chat-011c/native-security-before-v4.json` | not a Node test command | 1 | 73.572 | Selected reviewed-baseline comparison: functional failure retained; observer/cadence/cleanup gates pass |
| native-security-seeded-after-v4 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios mixed-security-invalidation --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern seeded --label native-security-seeded-after-v4 --output dist/ts-chat-011c/native-security-seeded-after-v4.json` | not a Node test command | 0 | 80.360 | Selected current native evidence: PASS |
| observer-withdraw-v3-lint / `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing-transitions.ts benchmarks/chat-room-typing-continuous.ts` | not a Node test command | 0 | 5.518 | PASS; scoped/development/performance record retained |
| observer-withdraw-v3-perf-type / `npm run perf:typecheck` | not a Node test command | 0 | 6.808 | PASS; scoped/development/performance record retained |
| offline-integration-contracts-v1 / `node --import tsx --test tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts tests/performance-room-typing-replay.test.ts` | 43 / 0 / 0 / 0 | 0 | 0.595 | PASS; scoped/development/performance record retained |
| offline-integration-lint-v1 / `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing-continuous.ts benchmarks/chat-room-typing-transitions.ts benchmarks/chat-room-typing-replay.ts` | not a Node test command | 0 | 5.255 | PASS; scoped/development/performance record retained |
| offline-original-check-v1 / `npm run perf:chat-typing -- --continuous --sizes 1000 --scenarios original-mixed-reproduction --original-seconds 9 --seed 0 --jitter-percent 0 --iterations 1 --warmup 0 --label offline-original-check-v1 --output dist/ts-chat-011c/offline-original-check-v1.json` | not a Node test command | 0 | 23.452 | Selected current native evidence: PASS |
| oracle-frontier-v2-final / `node --import tsx --test tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts` | 30 / 0 / 0 / 0 | 0 | 1.239 | PASS; scoped/development/performance record retained |
| oracle-frontier-v2-fixed-empty / `node --import tsx --test tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts` | 30 / 0 / 0 / 0 | 0 | 2.282 | PASS; scoped/development/performance record retained |
| oracle-frontier-v2-lint / `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing-transitions.ts` | not a Node test command | 0 | 12.070 | PASS; scoped/development/performance record retained |
| oracle-frontier-v2-perf-type / `npm run perf:typecheck` | not a Node test command | 0 | 8.042 | PASS; scoped/development/performance record retained |
| oracle-frontier-v2 / `node --import tsx --test tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts` | 28 / 2 / 0 / 0 | 1 | 0.946 | Failed/development result preserved; not substituted for final qualification |
| oracle-profile-v2-original-fixed / `node --cpu-prof --cpu-prof-dir=dist/ts-chat-011c --cpu-prof-name=oracle-v2-original-fixed.cpuprofile --expose-gc --import tsx benchmarks/chat-room-typing.ts --continuous --sizes 1000 --scenarios original-mixed-reproduction --original-seconds 9 --seed 0 --jitter-percent 0 --iterations 1 --warmup 0 --label oracle-profile-v2-original-fixed --output dist/ts-chat-011c/oracle-profile-v2-original-fixed.json` | not a Node test command | 1 | 12.950 | Failed/development result preserved; not substituted for final qualification |
| oracle-profile-v2-original / `node --cpu-prof --cpu-prof-dir=dist/ts-chat-011c --cpu-prof-name=oracle-v2-original.cpuprofile --expose-gc --import tsx benchmarks/chat-room-typing.ts --continuous --sizes 1000 --scenarios original-mixed-reproduction --original-seconds 9 --seed 0 --jitter-percent 0 --iterations 1 --warmup 0 --label oracle-profile-v2-original --output dist/ts-chat-011c/oracle-profile-v2-original.json` | not a Node test command | 1 | 3.499 | Failed/development result preserved; not substituted for final qualification |
| oracle-profile-v3-original / `node --cpu-prof --cpu-prof-dir=dist/ts-chat-011c --cpu-prof-name=oracle-v3-original.cpuprofile --expose-gc --import tsx benchmarks/chat-room-typing.ts --continuous --sizes 1000 --scenarios original-mixed-reproduction --original-seconds 9 --seed 0 --jitter-percent 0 --iterations 1 --warmup 0 --label oracle-profile-v3-original --output dist/ts-chat-011c/oracle-profile-v3-original.json` | not a Node test command | 0 | 12.883 | PASS; scoped/development/performance record retained |
| oracle-withdraw-cache-v3 / `node --import tsx --test tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts` | 30 / 0 / 0 / 0 | 0 | 0.512 | PASS; scoped/development/performance record retained |
| original-fixture-driver-lint / `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing-continuous.ts` | not a Node test command | 0 | 4.726 | PASS; scoped/development/performance record retained |
| original-fixture-perf-type / `npm run perf:typecheck` | not a Node test command | 0 | 5.859 | PASS; scoped/development/performance record retained |
| qualify-mixed-1000-v1 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios sustained-mixed-activity --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --continuous-percent 50 --activity-pattern round-robin --label qualify-mixed-1000-v1 --output dist/ts-chat-011c/qualify-mixed-1000-v1.json` | not a Node test command | 1 | 43.380 | Failed/development result preserved; not substituted for final qualification |
| qualify-mixed-1000-v2 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios sustained-mixed-activity --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --continuous-percent 50 --activity-pattern round-robin --label qualify-mixed-1000-v2 --output dist/ts-chat-011c/qualify-mixed-1000-v2.json` | not a Node test command | 1 | 43.186 | Failed/development result preserved; not substituted for final qualification |
| qualify-mixed-1000-v3 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios sustained-mixed-activity --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --continuous-percent 50 --activity-pattern round-robin --label qualify-mixed-1000-v3 --output dist/ts-chat-011c/qualify-mixed-1000-v3.json` | not a Node test command | 1 | 43.331 | Failed/development result preserved; not substituted for final qualification |
| qualify-mixed-1000-v4 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios sustained-mixed-activity --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --continuous-percent 50 --activity-pattern round-robin --label qualify-mixed-1000-v4 --output dist/ts-chat-011c/qualify-mixed-1000-v4.json` | not a Node test command | 0 | 77.031 | Selected current native evidence: PASS |
| qualify-retained-mixed-1000-v4 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios mixed-start-stop-refresh --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern round-robin --label qualify-retained-mixed-1000-v4 --output dist/ts-chat-011c/qualify-retained-mixed-1000-v4.json` | not a Node test command | 0 | 30.644 | Selected current native evidence: PASS |
| qualify-security-1000-v4 / `npm run perf:chat-typing -- --continuous --module realtime/src/messaging/room-typing.ts --sizes 1000 --scenarios mixed-security-invalidation --iterations 1 --warmup 0 --seed 2026 --jitter-percent 5 --primary-seconds 36 --activity-pattern round-robin --label qualify-security-1000-v4 --output dist/ts-chat-011c/qualify-security-1000-v4.json` | not a Node test command | 0 | 79.089 | Selected current native evidence: PASS |
| replay-core-lint-v2 / `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing-replay.ts tests/performance-room-typing-replay.test.ts` | not a Node test command | 0 | 4.557 | PASS; scoped/development/performance record retained |
| replay-core-lint / `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing-replay.ts tests/performance-room-typing-replay.test.ts` | not a Node test command | 1 | 3.903 | Failed/development result preserved; not substituted for final qualification |
| replay-core-perf-types / `node node_modules/typescript/bin/tsc -p tsconfig.performance.json` | not a Node test command | 0 | 5.458 | PASS; scoped/development/performance record retained |
| replay-core-tests / `node --import tsx --test --test-reporter=tap tests/performance-room-typing-replay.test.ts` | 13 / 0 / 0 / 0 | 0 | 0.513 | PASS; scoped/development/performance record retained |
| unused-c-authority / `node --import tsx --test tests/realtime-room-typing-authority.test.ts` | 8 / 0 / 0 / 0 | 0 | 36.421 | PASS; scoped/development/performance record retained |

### Additional focused agent command records

| Scoped scheduler/oracle command / log | Pass / fail / skip / cancel | Exit | Duration seconds |
| --- | --- | --- | --- |
| node --import tsx --test --test-reporter=tap tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts / oracle-contracts-initial.log | 21 / 4 / 0 / 0 | 1 | 0.660 |
| node --import tsx --test --test-reporter=tap tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts / oracle-contracts-after-name-prefix-fixes.log | 25 / 0 / 0 / 0 | 0 | 0.767 |
| node --import tsx --test --test-reporter=tap tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts / oracle-contracts-deadline-cancellation.log | 27 / 0 / 0 / 0 | 0 | 0.663 |
| node --import tsx --test --test-reporter=tap --test-name-pattern=older pending tests/performance-room-typing-mixed-oracle.test.ts / oracle-older-renewal-initial.log | 0 / 1 / 0 / 0 | 1 | 0.618 |
| node --import tsx --test --test-reporter=tap tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts / oracle-contracts-reconciled-requirements.log | 28 / 0 / 0 / 0 | 0 | 0.809 |
| node --import tsx --test --test-reporter=tap tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts / oracle-contracts-initial-blocks-final.log | 29 / 0 / 0 / 0 | 0 | 0.692 |
| node --import tsx --test --test-reporter=tap --test-name-pattern=safe superset tests/performance-room-typing-mixed-oracle.test.ts / oracle-superset-reference.log | 1 / 0 / 0 / 0 | 0 | 0.572 |
| node --import tsx --test --test-reporter=tap tests/performance-room-typing-oracle.test.ts tests/performance-room-typing-mixed-oracle.test.ts / oracle-contracts-incremental-final.log | 30 / 0 / 0 / 0 | 0 | 0.563 |
| node --import tsx --test --test-reporter=tap tests/realtime-room-typing-mixed-progress.test.ts / exact-baseline-992345b.log | 0 / 1 / 0 / 0 | 1 | 0.879 |
| node --import tsx --test --test-reporter=tap tests/realtime-room-typing-mixed-progress.test.ts tests/realtime-room-typing-progress.test.ts / mixed-candidate-v1.log | 51 / 0 / 0 / 0 | 0 | 38.831 |
| node node_modules/eslint/bin/eslint.js tests/realtime-room-typing-mixed-progress.test.ts tests/realtime-room-typing-progress.test.ts / scoped lint/type | — / — / — / — | 0 | 5.408 |
| node node_modules/typescript/bin/tsc -p realtime/tsconfig.test.json / scoped lint/type | — / — / — / — | 0 | 6.230 |
| node --import tsx --test --test-reporter=tap --test-name-pattern=seeded tests/realtime-room-typing-mixed-progress.test.ts / seeded-expiry-v2.log | 5 / 0 / 0 / 0 | 0 | 18.635 |
| node --import tsx --test --test-reporter=tap --test-name-pattern="tabs\|devices\|hidden blocked" tests/realtime-room-typing-mixed-progress.test.ts / devices-hidden-v3.log | 5 / 0 / 0 / 0 | 0 | 0.376 |
| node --import tsx --test --test-reporter=tap --test-name-pattern=stop-resilient tests/realtime-room-typing-mixed-progress.test.ts / security-observable-v4.log | 9 / 0 / 0 / 0 | 0 | 0.944 |
| node --import tsx --test tests/realtime-room-typing-mixed-progress.test.ts / Evolving development fixture; exact input bytes were not frozen, so this is not final qualification. | 15 / 3 / 0 / 0 | 1 | 6.484 |
| npm run realtime:typecheck / Initial development candidate before the final callback cleanup; final validation will execute this again. | — / — / — / — | 0 | 8.267 |
| node --import tsx --test --test-reporter=tap tests/performance-room-typing-replay.test.ts / Initial core contracts before adding the reentrant capture hard-cap regression; direct tool output retained in conversation | 12 / 0 / 0 / 0 | 0 | 0.523 |
| node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing-replay.ts tests/performance-room-typing-replay.test.ts / Initial targeted lint before later reentrant contract | — / — / — / — | 0 | 4.704 |
| node node_modules/typescript/bin/tsc -p tsconfig.performance.json / Initial performance typecheck before later reentrant contract | — / — / — / — | 0 | 5.686 |

Focused oracle rows use recorded command wall time. The mixed-progress agent records Node runner duration for test commands and tool wall time for lint/types; early root-development and capture/replay rows use their recorded wall time. Raw ledgers preserve both runner and wall fields where available. Name-filter commands select permanent cases without disabling or skipping them. Final replay-core executions and the corrected prefer-const lint failure have full command metadata in the preceding table; they are not duplicated here.

The first complete unit attempt failed only the obsolete expectation that an ordinary stop abandons work; its privacy projections remain asserted, and the corrected case now requires zero ordinary-stop abandonment plus an actually completed safe pass. Both fixed-key diagnostic tests retain hard-security first-cause/exactly-once behavior. Oracle development failures exposed prefix/self filtering, device label mapping and older-cohort requirement matching; original failed output remains alongside final strict contracts. These failures are not environment blockers or successful final results. No test was disabled, assertion weakened, timeout raised, expiry extended or forced process exit used. All required core commands and selected performance windows are executed. Final diff and source-control checks follow document generation and are reported with the published commit. Full baseline distribution permutations and a new private rendering-browser rerun remain explicitly outside the selected conditional scope.

## Resource cleanup, deployment and limitations

All selected native cleanup records contain zero sources, account/view/room indexes, projections, pending/running work, expiry entries, timers, immediate continuations, occupancy owner work and oracle resources. All three full browser executions terminate naturally after two successful realtime shutdowns each. The owned database audit reports zero clients, fixture schemas and temporary roles in each of the chat, realtime and messaging test databases. The task container and anonymous volume are absent, temporary credentials are removed, and all five pre-existing containers plus the cached PostGIS image are preserved. Database operations after task shutdown are zero.

No migration, dependency, protocol, connection, subscription, UI redesign, new persistent activity or production infrastructure change is introduced. Existing migration027/grants and a single realtime replica remain deployment prerequisites; no production deployment or data operation was performed. Restart discards ephemeral state; recovery requires new genuine input. Rollback compatible binaries without removing saved consent or applied migrations.

The original reviewed baseline fails deterministic mixed liveness even where real timers pass on this hardware. Native producer and bounded-recorder overhead is measured in the live window; strict model replay has its separate CPU, memory and wall-time record after native cleanup. The mixed path adds shared indexed work and O(log A) viewer queries; no per-viewer full population is retained. Timing targets are hardware/workload observations, and any 20ms/50ms misses above remain limitations. Earlier failures are preserved rather than overwritten. These measurements do not establish production capacity, cross-replica correctness or indefinite heap stability.

## Source-control delivery

Reviewed starting commit remains `992345bd21920c24929ef8e99c723857badea263`; it is not reported as the completed C implementation. The existing feature branch and PR #6 are retained, with no main merge or history rewrite. After this document is committed, the PR delivery section and final report record the new commit, authenticated matching remote SHA, baseline ancestry, exact-head terminal GitHub Actions and working-tree status. This avoids inventing a self-referential future commit SHA inside its own contents.
