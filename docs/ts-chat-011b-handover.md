# TS-CHAT-011B - Continuous typing scheduler fairness (CHAT-R19)

The subsequent [TS-CHAT-011C handover](ts-chat-011c-handover.md) starts from `992345b` and addresses distributed explicit-stop starvation. The 011B implementation and measurements below remain historical evidence for that reviewed commit; they are not relabelled as 011C validation.

## Expanded requirements follow-up

Current correctness, required validation and cleanup are qualified. Two synchronous callbacks missed the 20ms aim (22.457ms and 36.100ms); those measured limitations are retained below. Publication SHA, authenticated remote identity and terminal CI are verified after this document is committed.

Current typing source SHA-256: `4e0a21f8778b5bd10a9f8985cd4335924147e69bc7e1928530ca16de62e3edf0`. Starting baseline remains `d0f03f33ee894735e614b3772c1f23a0843ea428`; the completed implementation `7f3ddf4412387ab34d58806fad6b1a0a341274e1` is preserved as the follow-up parent. The existing feature branch and PR #6 remain the delivery target; no main merge or additional branch/PR is authorised.

### Changes and preservation

CHAT-R19 was caused by ordinary accepted activity repeatedly replacing unfinished publication work. Under sustained staggered input the same early viewers could be revisited while later authorised viewers received no renewed frame. Unchanged ordinary permission responses could cause the same restart. Security-critical invalidation must still discard obsolete facts, so a blanket removal of work/authority checks would not correct the defect safely.

The scheduler correction remains a finite running pass plus one coalesced ordinary follow-up. The follow-up adds a fixed 12-key aggregate `abandonedPublicationReasons` snapshot: authority, policy, expiry, stop, view, departure, user, session, room, service, shutdown and superseded. Each started pass settles once; the first invalidating reason is retained. Aggregate reason counts reconcile with abandoned passes and retain no account, room or session identities. The existing work/cache and source/authority fences remain in force.

Equivalent individual permission responses and longer bounds preserve safe work. A fresh bulk authority snapshot is conservatively fenced while its security-sensitive index is unavailable; equivalence is not assumed from matching participant counts. The source and account limits, one coalesced intent per room, four active jobs and event-loop yielding are retained. Timings remain 3s refresh, 4s inactivity, 8s server expiry, 10s client safety expiry and 2s minimum accepted refresh.

A finite pass captures immutable source/order/deadline facts; a later refresh cannot extend its captured expiry or restore expired/revoked activity. Consent, bilateral blocking, membership/admission, session, read/posting authority, visibility, room lifecycle and shutdown still invalidate unsafe work before disclosure. Hidden names, counts, revisions and deadlines remain filtered before publication. Ordinary unblocked calculation remains O(S + A log A + V), with O(S) shared captured facts and bounded viewer strings. Cached exclusions and recovery-floor work retain the existing 011A qualifications; dense filtering is not claimed constant-time.

### Exact original deterministic comparison

| Observation during 9,000 logical ms and 4,000 accepted inputs | Reviewed d0 | Current replay |
|---|---:|---:|
| Fresh / starved eligible viewers | 48 / 952 | 1000 / 0 |
| Expired latest viewer frames | 952 | 0 |
| Outgoing live frames | 6864 | 143000 |
| First / middle / final freshly updated | yes / no / no | yes / yes / yes |
| Fresh viewers after separate 40ms settlement | 1000 | 1000 |

The adapter extracts the unchanged permanent test’s clock, setup and exact 3×(advance1ms + one continuation) loop for both actual manager factories. Only assertions for diagnostic fields absent from d0 are conditional. Functional observations are recorded before the zero-starvation assertion: the baseline child’s exit 1 is the expected 952≠0 failure, not an environmental blocker. Both fixtures clean all owned resources to zero. `expiredBetweenFrames=0` on the baseline alone is not a pass: its 952 unreplaced latest frames are separately expired. The qualified adapter, source hashes, exact arguments and failed first adapter revision are retained in `dist/ts-chat-011b-followup`.

### Literal original actual-timer comparison

This separate replay preserves the original simultaneous initial start/publication and successive approximately three-millisecond input for 12 actual seconds. The already-confirmed snapshot remains valid for 45 seconds and sessions for 120 seconds, so no renewal/index transition can invalidate this original fixture. The archived actual-manager harness is adapted only for import depth, hashing its executed adapter and measuring quiet settlement after freezing live observations. It is not a substituted projection or fake-clock implementation. Both phases execute identical adapter bytes. This replay does not claim a 30-second authority boundary; the steady 36-second primary supplies that distinct proof.

| Literal live / separate quiet observation | Reviewed d0 | Current core |
|---|---:|---:|
| Actual sustained seconds | 12 | 12 |
| Accepted refreshes (plus 1,000 initial starts) / rejected | 3998 / 0 | 3996 / 0 |
| Live fresh / starved viewers | 0 / 1000 | 1000 / 0 |
| Maximum live expired-frame gap ms | 7100.000 | 0.000 |
| Quiet settlement ms / new frames / fresh viewers | 15.063 / 1000 / 1000 | 16.442 / 1000 / 1000 |
| Cleanup | PASS | PASS |

Executed adapter SHA-256: `7cc7b1ecf142c475d0e900c438d090fda4f10c5d0d46dfc53b1802126ad967a8`. The baseline's expected exit 1 is its failed live correctness result; both cleanup audits pass. Post-stop frames are excluded from live delivery.

### Additional permanent regression coverage

15 supplemental cases cover recurring bursts and a highly active rate-limited actor; yielded viewer-consent and viewer-session changes; unblock and admission replacement; cross-room navigation; owner-authority loss and degradation; repeated creation/disposal including optional publication failures; and detached fixed-key abandonment accounting. Existing original reproductions, seeded traffic, devices, sparse/dense blocks, non-sharing viewers, renewal, ordinary message checks and expiry suites remain in place.

The selected final full unit command passed 2246/2246, with zero failures/skips/cancellations, exit 0 and 115.543s wall.

The earlier `ext-unit` execution passed 2,237 tests before the nine new independent-oracle contracts became ordinary unit inputs. Its scoped input proof is retained as intermediate evidence; it is not reused for the final complete unit count. The final unfiltered command includes the supplemental progress tests and every oracle contract.

### Repeatable native scenarios and measurement

The existing benchmark entry retains all 14 finite scenarios. Its `--continuous` mode now selects the named staggered, busy-room, five-room, mixed start/stop, equivalent-authority and security-invalidation workloads. `--refresh-ms`, deterministic `--seed`, `--jitter-percent`, transition/authority duration and explicit authority-request interval are recorded with actual input intervals. Fixture construction, index readiness, initial publication, sustained input, quiet settlement and cleanup are separate phases. Consent-disabled producer slots are separately suppressed without removing their authorised reader subscriptions from the denominator. Neither post-input settling nor arbitrary duplicate frames qualify delivery. These large native fixtures use one source per account and no bilateral blocks; devices, sparse/dense blocking and non-sharing cases are separately covered by permanent manager tests and the applicable browser cohorts. The native transition oracle is scoped to its fixture populations.

The six expanded-mode windows use the exact archived v4 harness (`8edf57a38830cef79a083d8bdf36571dd1779f19448a431b7d6de53c056e6bba`); all three source byte hashes are retained under `qualified-v4-harness/provenance.json`. Its production module is the current 4e0a21f8 source, and its entrypoint and transition oracle match the current files. The later positive-harness change applies the existing two-native-cycle setup branch to positive-only workloads and updates matching setup metadata; the expanded scenarios already took that branch. The final guard checks every permitted startup-only text transformation rather than claiming identical whole-harness hashes.

The paired positive/current and reviewed-baseline matrix executed identical v5 native-harness bytes, SHA-256 `a1d7715be8a7bbfb5a6148448af77a216d76766370c5f8043ecb648570e9fcee`, archived with the entrypoint/oracle in `qualified-v5-harness/provenance.json`. After both executions, only the quoted `configuration.sourceCadenceDefinition` description was corrected: the stale text claimed the primary retained simultaneous starts, while the executed setup actually used two real staggered cycles. The artifacts already record `setupNativeCycles=2`, `setupRefreshDelayMs=0` and per-sample `setup.mode=phase-aligned-two-native-cycles`. The corrected published native file is `b33d34820d16c3b95c6c81971bbe66db294c506c53c74a58e8d125032dda5d5e`. This is a prose-only erratum, not a measured algorithm change; raw outputs and their executed hashes were not edited or relabelled. The final guard verifies exact archived bytes, identical v5 before/after execution, the single allowed quoted-literal replacement and equality of the resulting full source to the published file. The v4 guard composes its reviewed startup-only changes with that same descriptive erratum.

Phase-aligned setup performs two real staggered input cycles before measurement, with each actor reaching its normal refresh phase. This avoids aging a simultaneous initial start by an extra three-second delay plus a further three-second source spread. Input remains continuous during the sustained window. The separate literal original real-timer replay retains simultaneous initial publication, a fixed valid snapshot and the original three-millisecond producer, so the original scenario is not replaced by this steady-state setup.

| Current selected scenario | Accounts | Phase | Seconds | Accepted / rejected | Continuously authorised | Requiring / served | Starved | Max required delay ms | Started / completed / abandoned | Superseded | Reasons | Max pending / active | Max sync / loop ms | Retained bytes | Cleanup |
|---|---:|---|---:|---|---:|---|---:|---:|---|---:|---|---|---|---:|---|
| mixed-start-stop-refresh | 1000 | measured 1 | 12 | 3962 / 0 | 1000 | 1000 / 1000 | 0 | 133.000 | 251 / 232 / 19 | 0 | stop:19 | 1 / 1 | 9.695 / 26.362 | 103000 | PASS |
| mixed-start-stop-refresh | 1000 | measured 2 | 12 | 3961 / 0 | 1000 | 1000 / 1000 | 0 | 180.512 | 250 / 236 / 14 | 0 | stop:14 | 1 / 1 | 10.376 / 25.952 | 103000 | PASS |
| continuous-authority-renewal | 1000 | measured 1 | 12 | 3939 / 62 | 1000 | 1000 / 1000 | 0 | 74.251 | 251 / 250 / 1 | 0 | authority:1 | 1 / 1 | 12.213 / 36.733 | 103000 | PASS |
| continuous-authority-renewal | 1000 | measured 2 | 12 | 3939 / 60 | 1000 | 1000 / 1000 | 0 | 79.617 | 247 / 245 / 2 | 0 | authority:2 | 1 / 1 | 36.100 / 41.681 | 103000 | PASS |
| security-invalidation-during-continuous-work | 1000 | measured 1 | 12 | 3980 / 21 | 1000 | 1000 / 1000 | 0 | 114.268 | 252 / 250 / 2 | 0 | authority:2 | 1 / 1 | 15.326 / 31.621 | 103000 | PASS |
| security-invalidation-during-continuous-work | 1000 | measured 2 | 12 | 3976 / 21 | 1000 | 1000 / 1000 | 0 | 87.792 | 250 / 249 / 1 | 0 | authority:1 | 1 / 1 | 9.553 / 33.374 | 103000 | PASS |
| staggered-continuous-refresh | 50 | warmup 1 | 9 | 150 / 0 | 50 | 50 / 50 | 0 | 49.161 | 150 / 150 / 0 | 0 | none | 1 / 1 | 1.933 / 17.498 | 5050 | PASS |
| staggered-continuous-refresh | 50 | measured 1 | 9 | 150 / 0 | 50 | 50 / 50 | 0 | 48.993 | 150 / 150 / 0 | 0 | none | 1 / 1 | 1.948 / 17.613 | 5050 | PASS |
| staggered-continuous-refresh | 50 | measured 2 | 9 | 150 / 0 | 50 | 50 / 50 | 0 | 49.366 | 150 / 150 / 0 | 0 | none | 1 / 1 | 2.499 / 17.924 | 5050 | PASS |
| staggered-continuous-refresh | 50 | measured 3 | 9 | 150 / 0 | 50 | 50 / 50 | 0 | 49.277 | 150 / 150 / 0 | 0 | none | 1 / 1 | 2.522 / 18.432 | 5050 | PASS |
| staggered-continuous-refresh | 100 | warmup 1 | 9 | 300 / 0 | 100 | 100 / 100 | 0 | 56.216 | 150 / 150 / 0 | 0 | none | 1 / 1 | 7.390 / 25.559 | 10100 | PASS |
| staggered-continuous-refresh | 100 | measured 1 | 9 | 300 / 0 | 100 | 100 / 100 | 0 | 50.082 | 150 / 150 / 0 | 0 | none | 1 / 1 | 2.729 / 18.465 | 10100 | PASS |
| staggered-continuous-refresh | 100 | measured 2 | 9 | 300 / 0 | 100 | 100 / 100 | 0 | 49.831 | 150 / 150 / 0 | 0 | none | 1 / 1 | 3.014 / 18.235 | 10100 | PASS |
| staggered-continuous-refresh | 100 | measured 3 | 9 | 300 / 0 | 100 | 100 / 100 | 0 | 51.801 | 150 / 150 / 0 | 0 | none | 1 / 1 | 5.091 / 25.002 | 10100 | PASS |
| staggered-continuous-refresh | 250 | warmup 1 | 9 | 750 / 0 | 250 | 250 / 250 | 0 | 60.025 | 171 / 171 / 0 | 0 | none | 1 / 1 | 8.557 / 25.936 | 25750 | PASS |
| staggered-continuous-refresh | 250 | measured 1 | 9 | 750 / 0 | 250 | 250 / 250 | 0 | 58.215 | 171 / 171 / 0 | 0 | none | 1 / 1 | 5.272 / 23.609 | 25750 | PASS |
| staggered-continuous-refresh | 250 | measured 2 | 9 | 750 / 0 | 250 | 250 / 250 | 0 | 59.253 | 172 / 172 / 0 | 0 | none | 1 / 1 | 4.337 / 19.972 | 25750 | PASS |
| staggered-continuous-refresh | 250 | measured 3 | 9 | 749 / 0 | 250 | 250 / 250 | 0 | 59.237 | 171 / 170 / 0 | 0 | none | 1 / 1 | 5.496 / 21.070 | 25750 | PASS |
| staggered-continuous-refresh | 500 | warmup 1 | 9 | 1500 / 0 | 500 | 500 / 500 | 0 | 62.168 | 181 / 181 / 0 | 0 | none | 1 / 1 | 8.056 / 20.218 | 51500 | PASS |
| staggered-continuous-refresh | 500 | measured 1 | 9 | 1500 / 0 | 500 | 500 / 500 | 0 | 66.622 | 180 / 180 / 0 | 0 | none | 1 / 1 | 11.879 / 27.247 | 51500 | PASS |
| staggered-continuous-refresh | 500 | measured 2 | 9 | 1498 / 0 | 500 | 500 / 500 | 0 | 84.479 | 183 / 182 / 0 | 0 | none | 1 / 1 | 22.457 / 34.439 | 51500 | PASS |
| staggered-continuous-refresh | 500 | measured 3 | 9 | 1499 / 0 | 500 | 500 / 500 | 0 | 84.347 | 180 / 180 / 0 | 0 | none | 1 / 1 | 14.487 / 37.618 | 51500 | PASS |
| sustained-busy-room | 1000 | warmup 1 | 36 | 11994 / 6 | 1000 | 1000 / 1000 | 0 | 87.867 | 762 / 761 / 0 | 0 | none | 1 / 1 | 17.058 / 32.866 | 103000 | PASS |
| sustained-busy-room | 1000 | measured 1 | 36 | 11994 / 6 | 1000 | 1000 / 1000 | 0 | 76.520 | 767 / 766 / 0 | 0 | none | 1 / 1 | 14.658 / 24.723 | 103000 | PASS |
| sustained-busy-room | 1000 | measured 2 | 36 | 11994 / 5 | 1000 | 1000 / 1000 | 0 | 69.584 | 767 / 766 / 0 | 0 | none | 1 / 1 | 16.751 / 38.175 | 103000 | PASS |
| sustained-busy-room | 1000 | measured 3 | 36 | 11993 / 6 | 1000 | 1000 / 1000 | 0 | 75.070 | 765 / 765 / 0 | 0 | none | 1 / 1 | 14.239 / 31.506 | 103000 | PASS |
| continuous-multiple-rooms | 1000 | measured 1 | 36 | 13489 / 7 | 1125 | 1125 / 1125 | 0 | 71.495 | 809 / 809 / 0 | 0 | none | 3 / 4 | 15.399 / 27.640 | 115605 | PASS |

Across all 27 selected warmup/measured windows, every continuously authorised viewer requiring an update received one during input: zero starved viewers, zero expired-frame gaps and no reader exclusions. Maximum legitimate required-update delay is 180.512ms; the lowest observed remaining valid-frame lifetime is 1834ms. These observed renewal margins retain the original eight-second server expiry.

| Current scenario / accounts | Phase | Delivered median / p95 / p99 ms | Max input-slot spacing ms | First / middle / final served | CPU user+system ms | Outbound frames / second | Heap delta / RSS bytes | Separate settlement ms / fresh |
|---|---|---|---:|---|---:|---:|---|---|
| mixed-start-stop-refresh / 1000 | measured 1 | 53.155 / 75.399 / 112.820 | 18.792 | 1000: yes/yes/yes | 7000.000 | 241813 / 20126.637 | 15049576 / 236814336 | 20.631 / 1000 |
| mixed-start-stop-refresh / 1000 | measured 2 | 54.671 / 77.122 / 108.436 | 19.252 | 1000: yes/yes/yes | 6640.000 | 224085 / 18668.329 | 38788352 / 265367552 | 20.456 / 1000 |
| continuous-authority-renewal / 1000 | measured 1 | 46.572 / 58.028 / 67.668 | 27.269 | 1000: yes/yes/yes | 3328.000 | 84000 / 6993.983 | 47369992 / 264163328 | 15.075 / 1000 |
| continuous-authority-renewal / 1000 | measured 2 | 50.963 / 61.016 / 69.855 | 37.195 | 1000: yes/yes/yes | 3405.000 | 82999 / 6914.761 | 8712088 / 262791168 | 14.393 / 1000 |
| security-invalidation-during-continuous-work / 1000 | measured 1 | 52.782 / 67.151 / 79.879 | 22.147 | 1000: yes/yes/yes | 5063.000 | 128527 / 10698.668 | 35300552 / 264978432 | 21.538 / 1000 |
| security-invalidation-during-continuous-work / 1000 | measured 2 | 56.936 / 70.766 / 78.859 | 32.806 | 1000: yes/yes/yes | 4594.000 | 125999 / 10498.103 | 8218128 / 263204864 | 21.358 / 1000 |
| staggered-continuous-refresh / 50 | warmup 1 | 47.317 / 48.349 / 48.768 | 73.275 | 50: yes/yes/yes | 219.000 | 7350 / 816.245 | 2109240 / 106614784 | 0.045 / 50 |
| staggered-continuous-refresh / 50 | measured 1 | 47.355 / 48.442 / 48.761 | 73.136 | 50: yes/yes/yes | 266.000 | 7350 / 816.211 | 2774696 / 112844800 | 0.048 / 50 |
| staggered-continuous-refresh / 50 | measured 2 | 47.344 / 48.587 / 49.028 | 74.092 | 50: yes/yes/yes | 110.000 | 7350 / 815.698 | 6516816 / 113950720 | 0.039 / 50 |
| staggered-continuous-refresh / 50 | measured 3 | 47.461 / 48.569 / 48.998 | 74.996 | 50: yes/yes/yes | 31.000 | 7350 / 815.415 | 6992936 / 115605504 | 0.046 / 50 |
| staggered-continuous-refresh / 100 | warmup 1 | 47.751 / 49.219 / 52.405 | 43.826 | 100: yes/yes/yes | 172.000 | 15000 / 1663.978 | 750480 / 115638272 | 0.082 / 100 |
| staggered-continuous-refresh / 100 | measured 1 | 47.682 / 48.969 / 49.593 | 44.609 | 100: yes/yes/yes | 204.000 | 14999 / 1666.566 | 8882960 / 128217088 | 13.391 / 100 |
| staggered-continuous-refresh / 100 | measured 2 | 47.738 / 48.991 / 49.393 | 43.902 | 100: yes/yes/yes | 219.000 | 15000 / 1666.364 | 11642000 / 130908160 | 0.074 / 100 |
| staggered-continuous-refresh / 100 | measured 3 | 47.777 / 49.112 / 50.039 | 43.908 | 100: yes/yes/yes | 390.000 | 14999 / 1665.160 | 10257768 / 131923968 | 14.363 / 100 |
| staggered-continuous-refresh / 250 | warmup 1 | 46.967 / 50.819 / 57.755 | 27.331 | 250: yes/yes/yes | 485.000 | 42750 / 4744.727 | 5797576 / 157491200 | 0.146 / 250 |
| staggered-continuous-refresh / 250 | measured 1 | 46.629 / 50.333 / 56.223 | 27.325 | 250: yes/yes/yes | 485.000 | 42750 / 4745.253 | 18341360 / 165433344 | 8.161 / 250 |
| staggered-continuous-refresh / 250 | measured 2 | 46.434 / 51.048 / 58.136 | 27.208 | 250: yes/yes/yes | 687.000 | 43000 / 4777.132 | 16460184 / 171393024 | 0.093 / 250 |
| staggered-continuous-refresh / 250 | measured 3 | 47.559 / 50.786 / 52.303 | 27.253 | 250: yes/yes/yes | 1141.000 | 42512 / 4721.424 | 16684536 / 171937792 | 2.061 / 250 |
| staggered-continuous-refresh / 500 | warmup 1 | 46.895 / 59.668 / 61.290 | 19.899 | 500: yes/yes/yes | 1375.000 | 90500 / 10041.662 | 3531312 / 219684864 | 6.059 / 500 |
| staggered-continuous-refresh / 500 | measured 1 | 47.171 / 60.063 / 61.818 | 18.818 | 500: yes/yes/yes | 500.000 | 90000 / 9988.291 | 3780960 / 234385408 | 6.390 / 500 |
| staggered-continuous-refresh / 500 | measured 2 | 44.540 / 59.505 / 62.850 | 28.709 | 500: yes/yes/yes | 1453.000 | 91000 / 10106.340 | 6598360 / 244940800 | 4.269 / 500 |
| staggered-continuous-refresh / 500 | measured 3 | 46.495 / 60.338 / 63.492 | 33.873 | 500: yes/yes/yes | 1547.000 | 90000 / 9990.013 | 3715096 / 246398976 | 6.007 / 500 |
| sustained-busy-room / 1000 | warmup 1 | 49.156 / 57.777 / 67.010 | 21.895 | 1000: yes/yes/yes | 10827.000 | 698000 / 19387.668 | 11250064 / 254263296 | 9.995 / 1000 |
| sustained-busy-room / 1000 | measured 1 | 48.133 / 55.533 / 61.021 | 19.622 | 1000: yes/yes/yes | 11000.000 | 703560 / 19543.267 | 63572848 / 305373184 | 17.495 / 1000 |
| sustained-busy-room / 1000 | measured 2 | 47.983 / 55.553 / 61.733 | 31.079 | 1000: yes/yes/yes | 10391.000 | 703000 / 19519.370 | 38518984 / 303861760 | 14.817 / 1000 |
| sustained-busy-room / 1000 | measured 3 | 49.193 / 55.947 / 62.981 | 21.416 | 1000: yes/yes/yes | 10953.000 | 702000 / 19494.144 | 32764680 / 312274944 | 13.551 / 1000 |
| continuous-multiple-rooms / 1000 | measured 1 | 49.215 / 55.941 / 62.192 | 20.358 | 1000: yes/yes/yes; 10: yes/yes/yes; 25: yes/yes/yes; 40: yes/yes/yes; 50: yes/yes/yes | 9329.000 | 627852 / 17437.884 | 9717512 / 308441088 | 0.388 / 1125 |

Percentiles above are nearest-rank over fulfilled coalesced required targets in each individual window, not pooled across repetitions. Maximum required delay also includes an outstanding target’s age at the live cutoff. A young pending target does not imply starvation; all readers must already have made required progress and retained a valid presentation. Input-slot spacing includes OS batching, intentional stop slots and consent-suppressed slots, and is distinct from the accepted-source cadence budget. Heap/RSS includes the independent observer and driver; retained projection bytes count only bounded production viewer strings.

| Expanded scenario | Sample | Stops / fresh starts | Explicit authority requests / security mutations | Consent-suppressed slots | Max continuously-active initial / steady accepted interval ms | Max raw accepted interval ms | Unsafe / duplicate frames |
|---|---:|---|---|---:|---|---:|---|
| mixed-start-stop-refresh | 1 | 40 / 40 | 0 / 0 | 0 | 3054.000 / 3017.033 | 6050.000 | 0 / 0 |
| mixed-start-stop-refresh | 2 | 40 / 40 | 0 / 0 | 0 | 6057.000 / 3017.775 | 6063.000 | 0 / 0 |
| continuous-authority-renewal | 1 | 0 / 0 | 12 / 0 | 0 | 3052.000 / 6011.066 | 6011.000 | N/A (no transition-frame oracle) |
| continuous-authority-renewal | 2 | 0 / 0 | 12 / 0 | 0 | 3036.000 / 6007.885 | 6008.000 | N/A (no transition-frame oracle) |
| security-invalidation-during-continuous-work | 1 | 0 / 1 | 0 / 2 | 1 | 3053.000 / 6011.742 | 6012.000 | 0 / 0 |
| security-invalidation-during-continuous-work | 2 | 0 / 1 | 0 / 2 | 1 | 3055.000 / 6005.860 | 6006.000 | 0 / 0 |

All selected windows check protocol/subscription scope through `invalidOutboundFrames`. The mixed and security windows additionally run the transition-frame oracle and record unsafe/duplicate counts. Equivalent-authority windows use the fixed-population delivery/expiry oracle and final exact projection checks, so their unrecorded transition-frame counters are N/A rather than invented zeros. Distinct-account correctness is also covered by the permanent multi-device regressions and all controlled browser cohorts. Equivalent-authority stress requests are explicit fixture controls, not new production typing-triggered SQL or renewal timers.

| Reviewed baseline native scenario | Accounts | Seconds | Accepted / rejected | Requiring / served | Starved | Max required delay ms | Pass counters | Sync / loop ms | Retained bytes | Separate quiet settlement ms / fresh | Cleanup |
|---|---:|---:|---|---|---:|---:|---|---|---:|---|---|
| sustained-busy-room | 1000 | 36 | 11989 / 7 | 1000 / 0 | 1000 | 33195.418 | N/A / N/A / N/A | 17.583 / 35.258 | 103000 | 14.952 / 1000 | PASS |
| continuous-multiple-rooms | 1000 | 36 | 13490 / 9 | 1125 / 1125 | 0 | 2746.607 | N/A / N/A / N/A | 25.166 / 53.379 | 115605 | 14.300 / 1125 | PASS |

| Current cross-room accounts | Eligible / fresh / starved | Required deliveries | Fulfilled median / p95 / p99 / maximum ms | Authority snapshots during activity |
|---:|---|---:|---|---:|
| 1000 | 1000 / 1000 / 0 | 623999 | 49.251 / 55.950 / 62.224 / 71.495 | 1 |
| 10 | 10 / 10 / 0 | 171 | 18.620 / 44.676 / 44.781 / 44.793 | 1 |
| 25 | 25 / 25 / 0 | 652 | 32.120 / 48.160 / 48.318 / 48.387 | 1 |
| 40 | 40 / 40 / 0 | 1279 | 46.806 / 48.268 / 48.493 / 48.597 | 1 |
| 50 | 50 / 50 / 0 | 1751 | 47.144 / 48.713 / 49.037 / 49.243 | 1 |

Reviewed baseline native data at 50/100/250/500 accounts is N/A unless explicitly recorded; the paired primary and cross-room rows do not imply a complete baseline matrix at smaller sizes. The historical baseline primary and mixed-room results below remain distinct. Current-source required delivery percentiles, actual cadence, outbound frames, memory/RSS, CPU, every room and before/after settlement are retained in the selected JSON and rendered when the current measurements qualify.

**Missed scheduling targets, retained:** the following measured callbacks exceeded the 20ms aim. Their manager-lifetime pump maxima show that these are not solely external observer timings. No correlated trace establishes their causes; they cannot be assigned to GC, OS scheduling, JIT or observer work without evidence. Neither caused starvation or an expired-frame gap. No repetition removes or replaces an observation, and the 20ms target is not claimed universally met.

| Current scenario / accounts | Phase | Largest callback kind / duration ms | Manager lifetime pump max ms | Input / timer / immediate / observer peaks ms | Event-loop histogram max ms | Max required delay / expiry gap ms |
|---|---|---|---:|---|---:|---|
| continuous-authority-renewal / 1000 | measured 2 | typingImmediate / 36.100 | 36.092 | 0.253 / 4.673 / 36.100 / 0.656 | 41.681 | 79.617 / 0 |
| staggered-continuous-refresh / 500 | measured 2 | timer / 22.457 | 22.403 | 0.248 / 22.457 / 8.479 / 0.481 | 34.439 | 84.479 / 0 |

Recorded selected-window callbacks above 50ms: 0. This count concerns these selected native windows, not the separately retained historical or literal-replay measurements.

Fresh original500 median 2083.610ms → 6.360ms (99.695% reduction); retained projection strings 16686110 → 45500 bytes (99.727% reduction). Both complete 112-record 011A/current matrices passed. These measurements use identical hardware and the same current entrypoint; original runtime remains the preserved TS-CHAT-011 implementation.

| Fully-active accounts | Reviewed 011A median ms | Current median ms | Current retained bytes | Current maximum synchronous ms |
|---:|---:|---:|---:|---:|
| 50 | 0.804 | 0.768 | 4450 | 0.439 |
| 100 | 1.450 | 1.335 | 8900 | 0.750 |
| 250 | 3.289 | 3.233 | 22750 | 1.386 |
| 500 | 8.872 | 6.360 | 45500 | 2.897 |
| 1000 | 13.952 | 13.070 | 91000 | 5.648 |

Both full matrices retain all eight sizes and 14 scenarios, one warmup and three measured samples per record. Current largest measured synchronous section across all 112 scenarios/sizes is 10.816ms. These finite publication/transition timings are distinct from continuous-delivery percentiles and forced authority-renewal callbacks. Three samples support a controlled preservation comparison, not a universal improvement or production tail SLO.

### Retained follow-up development outcomes

| Artifact / scenario / accounts / measured sample | Record result | Starved / invalid scope / unsafe / duplicate frames | Sample problems |
|---|---|---|---|
| native-expanded-1000-final.json / mixed-start-stop-refresh / 1000 / 1 | PASS | 0 / 0 / 0 / 0 | none |
| native-expanded-1000-final.json / continuous-authority-renewal / 1000 / 1 | FAIL | 1000 / 0 / N/A / N/A | 1000 eligible viewers lacked an unexpired nonempty frame during ongoing activity; Input driver let an activity lease lapse |
| native-expanded-1000-final.json / security-invalidation-during-continuous-work / 1000 / 1 | FAIL | 1000 / 0 / 0 / 0 | 1000 eligible viewers lacked an unexpired nonempty frame during ongoing activity; Input driver let an activity lease lapse |
| native-expanded-1000-steady-v2.json / mixed-start-stop-refresh / 1000 / 1 | FAIL | 0 / 0 / 999 / 0 | Transition work emitted an unsafe or duplicate frame |
| native-expanded-1000-steady-v2.json / continuous-authority-renewal / 1000 / 1 | PASS | 0 / 0 / N/A / N/A | none |
| native-expanded-1000-steady-v2.json / security-invalidation-during-continuous-work / 1000 / 1 | PASS | 0 / 0 / 0 / 0 | none |
| native-mixed-oracle-diagnostic-v3.json / mixed-start-stop-refresh / 1000 / 1 | PASS | 0 / 0 / 0 / 0 | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 50 / 1 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 50 / 2 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 50 / 3 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 100 / 1 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 100 / 2 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 100 / 3 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 250 / 1 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 250 / 2 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 250 / 3 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 500 / 1 | FAIL | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / staggered-continuous-refresh / 500 / 2 | FAIL | 500 / 0 / N/A / N/A | 500 eligible viewers lacked an unexpired nonempty frame during ongoing activity; Input driver let an activity lease lapse |
| native-positive-after-followup.json / staggered-continuous-refresh / 500 / 3 | FAIL | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / sustained-busy-room / 1000 / 1 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / sustained-busy-room / 1000 / 2 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / sustained-busy-room / 1000 / 3 | PASS | 0 / 0 / N/A / N/A | none |
| native-positive-after-followup.json / continuous-multiple-rooms / 1000 / 1 | PASS | 0 / 0 / N/A / N/A | none |

A record result covers all of its warmup/measured samples; the sample problems column distinguishes an individual observation within a failed record. Failed or superseded development records never qualify the current result. Source activity must remain legitimately renewed: a source that misses admission long enough to reach its true eight-second deadline is an input/fixture validity failure, independently of whether viewers completed publication. No viewer is removed from the denominator and no expiry duration is extended to hide such a failure. The unqualified positive 500-account sample recorded its first denied refresh at approximately 1,981ms, an initial source interval of 8,055ms and a 14ms displayed-frame gap; required viewer delivery was below 64ms. The later phase-aligned setup corrects that initial cadence without changing the eight-second expiry.

The v2 mixed workload reported 999 unsafe flags but captured only the count, so their exact frame-level cause cannot be recovered. Its failure remains unqualified. The diagnostic v3 run passed on the same production source and options at a different real epoch; that does not erase v2 or establish a resolved production privacy bug. Separately, the ninth deterministic oracle contract proves a hybrid-population upper-bound hole: a still-safe older population may legitimately use refreshed contributing sources, while a bound one millisecond beyond the current permitted subset must fail. The current independent oracle uses a shared current minimum for the still-safe shape; all nine oracle contracts pass. This explains the proven logical oracle defect without attributing the earlier 999 flags to it.

### Current final validation and cleanup

| Command / evidence record | Passed / failed / skipped / cancelled | Exit | Wall seconds |
|---|---|---:|---:|
| `npm test -- --test-concurrency=2` / ext-unit-final | 2246 / 0 / 0 / 0 | 0 | 115.543 |
| `npm run lint` / ext-lint | N/A | 0 | 83.511 |
| `npm run messaging:typecheck` / ext-messaging-typecheck | N/A | 0 | 34.027 |
| `npm run chat:typecheck` / ext-chat-typecheck | N/A | 0 | 37.586 |
| `npm run realtime:typecheck` / ext-realtime-typecheck | N/A | 0 | 28.279 |
| `npm run realtime:client:typecheck` / ext-realtime-client-typecheck | N/A | 0 | 29.624 |
| `npm run perf:typecheck` / ext-perf-typecheck | N/A | 0 | 18.259 |
| `npm run build` / ext-web-build | N/A | 0 | 14.946 |
| `npm run realtime:build` / ext-realtime-build | N/A | 0 | 3.416 |
| `npm run chat:test:db` / ext-chat-test-db | 347 / 0 / 0 / 0 | 0 | 110.507 |
| `npm run realtime:test:db` / ext-realtime-test-db | 98 / 0 / 0 / 0 | 0 | 38.822 |
| `npm run chat:test:live` / ext-chat-test-live | 12 / 0 / 0 / 0 | 0 | 64.667 |
| `npm run chat:test:occupancy` / ext-chat-test-occupancy | 8 / 0 / 0 / 0 | 0 | 49.310 |
| `npm run chat:test:typing` / ext-group-typing-1 | 11 / 0 / 0 / 0 | 0 | 105.481 |
| `npm run chat:test:typing` / ext-group-typing-2 | 11 / 0 / 0 / 0 | 0 | 97.131 |
| `npm run chat:test:typing` / ext-group-typing-3 | 11 / 0 / 0 / 0 | 0 | 112.425 |

Three consecutive current group browser executions: PASS; all 3/10/25/50 cohorts, zero invariants and both shutdown cycles per execution verified. Current owned-resource cleanup: PASS; all three database client/schema/role counts zero, task container/volume and credential descriptor absent, five original containers preserved, no SQL after removal. No older 7f validation or cleanup record is substituted for these guards.

The expanded follow-up changes no private-messaging implementation, shared transport/authentication fixture or relevant dependency. The earlier 19-case private typing browser run and 269-case private database run remain scoped evidence for 7f3ddf4; they are not counted as fresh follow-up executions. The current unfiltered unit and realtime database commands cover affected shared regression surfaces.

### Remaining limitations and publication

The progress guarantee concerns sustained accepted ordinary activity under continuously valid authority. Real security/lifecycle changes still fence unsafe populations. An endless sequence of hard invalidations may prevent any snapshot remaining safe to publish; no guarantee is claimed for that adversarial workload. Hardware measurements are controlled local evidence, not a production capacity promise. The historical 76.808ms event-loop histogram outlier and 63.239ms earlier synchronous outlier remain below with their original qualifications; new outliers are reported separately rather than erased.

A new normal commit will include this follow-up on the existing feature branch. Its SHA, authenticated remote SHA, PR #6 head and terminal CI status are verified after commit/push and included in the final delivery report. Main is not merged.

## Completed 7f3ddf4 implementation — historical evidence

The remainder is the completed handover from commit `7f3ddf4412387ab34d58806fad6b1a0a341274e1`, preserved with heading depth adjusted. In that historical section, “final”, source hashes, 2,222-unit counts, benchmark maxima and browser runs refer to 7f3ddf4. They are not current-source follow-up validation. GitHub Verification #28 passed that commit before this expanded follow-up began.

Starting baseline: `d0f03f33ee894735e614b3772c1f23a0843ea428`. That commit completes 011A and is **not** the completed 011B correction. Work continues on `feature/ts-chat-011-live-group-typing-indicators` and existing [PR #6](https://github.com/ShareMyWebStuff/tutorseekers-railway/pull/6). Final new commit, normal remote push, CI result for that commit and unmerged PR state are recorded in the delivery report/PR after this handover is frozen. No new branch, pull request, history rewrite or merge into main is part of this ticket.

The final native matrix serves every required viewer during input: all 21 warmup/measured windows have zero starved viewers and zero expired-frame gaps, including repeated 36-second 1,000-account windows and the busy room plus four smaller rooms (1,125 viewers). Maximum legitimate required-update delay is 79.812ms against the one-second target. All instrumented callback maxima are at most 18.548ms; the separately investigated 76.808ms timer histogram outlier remains disclosed below. Fresh final-source 500-account processing/storage reductions both exceed 99% versus the original implementation. Final local checks passed: 2,222 unit tests, 714 SQL tests, 19 private typing, 12 live and eight occupancy browser tests, plus three consecutive complete 11-test group runs. Every final test command had zero failures/skips/cancellations and natural exit 0. Owned-resource cleanup passed; publication and remote CI identity are verified after the corrective commit as described below.

### Finding, reproduction and result

CHAT-R19 concerns scheduler liveness under ongoing accepted typing activity. The 011A implementation made each accepted start/refresh replace the room work object. `currentWork` then rejected the existing yielded generator. With 1,000 staggered sources, another legitimate input could arrive before a pass reached its viewer phase; work kept restarting even though the individual processing batches were short.

The initial regression uses the actual production manager with 1,000 eligible accounts, one accepted edit every 3ms, a three-second per-account refresh, 12 seconds of controlled ongoing activity and exactly one queued continuation between inputs. Setup can drain before measurement; qualifying observations do not stop input or drain pending work. The same test body loads the preserved baseline or corrected manager. It requires fresh in-traffic service and a usable nonempty, unexpired frame for every eligible viewer at approximately 100ms checkpoints. An unchanged valid frame does not require a redundant publication. These initial experiments precede the additional exact-interleaving, authority-renewal, native matrix and cross-room requirements below; they are retained evidence, not a substitute for that complete specification.

| Observation while accepted input continues | Starting baseline | Corrected candidate |
|---|---:|---:|
| Eligible accounts | 1000 | 1000 |
| Controlled activity duration | 12000ms | 12000ms |
| Viewers never freshly served in the activity window | 1000 | 0 |
| Worst unusable/expired viewer count at checkpoints | 1000 | 0 |
| Rejected controlled edits | 0 | 0 |
| Frames emitted during activity | 0 | 214000 |
| Regression exit | 1 | 0 |

The baseline reproduction and corrected candidate use the same final frame-usability oracle. These are initial standalone primary-case executions; the complete final suite and root verification records below qualify the release. Their live observations occur before any final input stop or drain.

The first exploratory detector demanded a new frame each second even when the existing authorised frame remained unchanged and valid. That was stricter than the existing coalescing/privacy contract. The corrected oracle checks actual frame usability plus fresh in-traffic service. The baseline still fails for all 1,000 eligible viewers under that identical final oracle; this is not a failure concealed by relaxing a test until both implementations pass.

### Original specification coverage and final release evidence

The original specification requires progress for continuously eligible viewers that need an update, with a one-second delivery target and renewal before expiry; it does not require a redundant event for every unchanged input. Its final native matrix includes 50/100/250/500/1,000 accounts, a primary 1,000-account window of at least 30 seconds spanning multiple typing expiries and a fixed authority renewal, and simultaneous service of four smaller rooms alongside the busy 1,000-account room. First, middle and final viewers remain in the eligible denominator throughout qualifying observations. Any post-traffic settlement is reported separately.

The final source contains 40 cases across the continuous (14), privacy (19) and authority (7) files. The unfiltered final repository unit run below includes all three files; these cases are not counted again as an independently executed 40-case final suite.

| Exact original interleaving | Recorded result |
|---|---:|
| Eligible accounts / fresh viewers | 1000 / 1000 |
| Initial starts / subsequent refreshes | 1000 / 3000 |
| One-millisecond clock advances plus scheduler turns after each refresh | 3 |
| Accepted inputs / controlled duration | 4000 / 9000ms |
| Starved / expired between frames | 0 / 0 |
| Minimum observed validity margin | 1974ms |

The integrated room-manager case executed 2996 ordinary permission checks during 9000ms of genuine input for 1000 accounts. It completed 85 publication passes, with 0 starved viewers, 0 never updated, 0 additional bulk occupancy queries and 0 typing database operations. Four restrictive response cases separately abandon exactly one obsolete yielded pass.

Coverage retained in the new suite:

- Seeds 19, 247 and 2026; shuffled source ordering and 1-8 ordinary edits before every continuation; first/middle/final viewer progress
- Simultaneous 1000-source refresh burst followed by ongoing staggered input
- Forty stops and forty genuine restarts, participant arrival and departure during publication; zero starved viewers and expiry gaps
- Sparse bilateral blocks with 1000 viewers/100 non-sharing authorised viewers; dense bilateral blocks with 100 viewers/10 non-sharing authorised viewers; exact visible names/counts checked
- Existing 2000 devices/1000 accounts, cold start, cross-room fairness and 36-second logical authority renewal retained
- Yielded invalidations: consent, presence, bilateral block, posting, membership, session expiry, session revocation, explicit stop, disconnect, subscription replacement, room suspension and shutdown
- Ordinary permission responses with changed posting authority/visibility key/shortened session bound/shortened room bound abandon exactly one obsolete running pass
- Pass accounting during input: started = completed + abandoned + active; after cleanup: started = completed + abandoned; all owned scheduler resources zero

The first expanded execution recorded 36/38 passes. The changed-visibility fixture incorrectly demanded a redundant frame when its permitted projection was unchanged; its corrected proof requires completed calculations and abandonment of the obsolete pass. The shutdown fixture initially counted the independent receiving client timer as a manager-owned timer; the client is now disposed separately. No production change or privacy assertion relaxation was used for either oracle correction. A targeted follow-up passed four cases, including the two corrections, a 9.3-second original-pattern deterministic model and session expiry after source-fact capture but before viewer delivery. Exact command scopes and exits remain below.

Focused-evidence limits: No new exact baseline replay of the added deterministic test was run in this focused batch; baseline failure evidence from the earlier continuous oracle and paired native benchmarks remains separate. Mixed stop/start coverage uses legitimate changes every 300ms, alongside continuous 3ms positive input. It does not claim progress during endless security-critical invalidation before every continuation.

Final native environment: v24.10.0, win32 10.0.19045/x64, Intel(R) Xeon(R) W-2135 CPU @ 3.70GHz, 12 logical CPUs. The final entry is `npm run perf:chat-typing -- --continuous`; the companion uses actual production typing and occupancy managers. Authority lookup is an in-memory controlled repository, and the occupancy owner performs its real calendar-boundary 30-second renewal. The typing cache remains 45 seconds.

Final native provenance (SHA-256): typing module `9d258a0f6143bf9853b75c049d249abf5f3bb2ed262b2c9aa48248ece51160ff`; companion harness `5a482a41024d1f2bbeb651298865f0e8046165b5f16e18ee84643da019ba586d`; benchmark entrypoint `982c85b029fcd9c9b4904633783684686fab6d7a16be122ad05f0c22b8b5d323`; authority owner `e30e89347cbc508a5597462fe8a553b3b8d60d20c29ad74db794c0690bbdf9bd`. The final guard checks these against the frozen source rather than borrowing a prior candidate's measurements.

Required-update oracle: First accepted-input timeline change using source.stamp.acceptedAt+8000 whose earliest-other-account deadline exceeds prior frame validUntil; replacement reaches that target; intervening changes coalesce. Intervening legitimate changes may coalesce; the latency denominator is required delivered targets, not every accepted keystroke. A pending target younger than one second at live cutoff is reported, and does not count as a starved viewer. Every qualifying sample is observed before input stops; post-settle figures cannot rescue a failed live sample. Percentiles use nearest rank over delivered coalesced required targets, separately from event-loop histogram percentiles. CPU/memory includes the scalar oracle, latest-frame observer and all manager/producer work in the same process.

| Accounts/scenario | Phase | Seconds | Accepted / rejected | Requiring updates / distinct served | Fresh / ever starved | Max required delay ms | Delivered latency median / p95 / p99 ms |
|---|---|---:|---|---|---|---:|---|
| 50 / sustained-continuous | warmup | 9 | 150 / 0 | 50 / 50 | 50 / 0 | 49.258 | 47.347 / 48.420 / 48.879 |
| 50 / sustained-continuous | measured 1 | 9 | 150 / 0 | 50 / 50 | 50 / 0 | 50.710 | 47.421 / 48.535 / 49.416 |
| 50 / sustained-continuous | measured 2 | 9 | 150 / 0 | 50 / 50 | 50 / 0 | 49.011 | 47.297 / 48.450 / 48.747 |
| 50 / sustained-continuous | measured 3 | 9 | 150 / 0 | 50 / 50 | 50 / 0 | 48.790 | 47.499 / 48.468 / 48.629 |
| 100 / sustained-continuous | warmup | 9 | 300 / 0 | 100 / 100 | 100 / 0 | 49.413 | 47.431 / 48.658 / 48.906 |
| 100 / sustained-continuous | measured 1 | 9 | 300 / 0 | 100 / 100 | 100 / 0 | 49.548 | 47.517 / 48.637 / 49.022 |
| 100 / sustained-continuous | measured 2 | 9 | 300 / 0 | 100 / 100 | 100 / 0 | 49.098 | 47.565 / 48.524 / 48.863 |
| 100 / sustained-continuous | measured 3 | 9 | 300 / 0 | 100 / 100 | 100 / 0 | 49.188 | 47.365 / 48.609 / 48.938 |
| 250 / sustained-continuous | warmup | 9 | 749 / 0 | 250 / 250 | 250 / 0 | 50.908 | 47.383 / 49.674 / 50.368 |
| 250 / sustained-continuous | measured 1 | 9 | 750 / 0 | 250 / 250 | 250 / 0 | 55.707 | 47.676 / 49.913 / 52.998 |
| 250 / sustained-continuous | measured 2 | 9 | 750 / 0 | 250 / 250 | 250 / 0 | 51.462 | 47.625 / 49.728 / 50.563 |
| 250 / sustained-continuous | measured 3 | 9 | 750 / 0 | 250 / 250 | 250 / 0 | 79.702 | 47.092 / 49.670 / 51.202 |
| 500 / sustained-continuous | warmup | 9 | 1500 / 0 | 500 / 500 | 500 / 0 | 62.523 | 45.002 / 51.210 / 58.777 |
| 500 / sustained-continuous | measured 1 | 9 | 1494 / 5 | 500 / 500 | 500 / 0 | 60.481 | 44.688 / 51.974 / 55.921 |
| 500 / sustained-continuous | measured 2 | 9 | 1499 / 0 | 500 / 500 | 500 / 0 | 59.752 | 45.942 / 51.543 / 54.652 |
| 500 / sustained-continuous | measured 3 | 9 | 1500 / 0 | 500 / 500 | 500 / 0 | 53.541 | 44.985 / 51.092 / 52.332 |
| 1000 / sustained-continuous | warmup | 36 | 11987 / 9 | 1000 / 1000 | 1000 / 0 | 79.812 | 46.427 / 52.735 / 62.458 |
| 1000 / sustained-continuous | measured 1 | 36 | 11994 / 6 | 1000 / 1000 | 1000 / 0 | 66.341 | 48.131 / 52.550 / 60.828 |
| 1000 / sustained-continuous | measured 2 | 36 | 11993 / 6 | 1000 / 1000 | 1000 / 0 | 66.598 | 47.550 / 52.047 / 59.898 |
| 1000 / sustained-continuous | measured 3 | 36 | 12000 / 0 | 1000 / 1000 | 1000 / 0 | 74.396 | 47.401 / 52.212 / 62.347 |
| 1000 / continuous-four-small-rooms | measured 1 | 36 | 13488 / 8 | 1125 / 1125 | 1125 / 0 | 74.336 | 46.487 / 52.536 / 61.692 |

| Accounts/scenario | Phase | Started / completed / abandoned passes | Max pending / active | Max synchronous / event-loop ms | Outgoing events/s | CPU ms | Heap delta / RSS / retained bytes | Post-settle ms / fresh viewers | Cleanup |
|---|---|---|---|---|---:|---:|---|---|---|
| 50 / sustained-continuous | warmup | 150 / 150 / 0 | 1 / 1 | 1.493 / 17.465 | 554.916 | 172.000 | 1204968 / 104849408 / 5050 | 0.044 / 50 | PASS |
| 50 / sustained-continuous | measured 1 | 150 / 150 / 0 | 1 / 1 | 2.772 / 19.874 | 555.501 | 63.000 | 1907792 / 105443328 / 5050 | 0.034 / 50 | PASS |
| 50 / sustained-continuous | measured 2 | 150 / 150 / 0 | 1 / 1 | 1.233 / 17.089 | 549.443 | 0.000 | 628464 / 105185280 / 5050 | 0.032 / 50 | PASS |
| 50 / sustained-continuous | measured 3 | 150 / 150 / 0 | 1 / 1 | 2.025 / 18.956 | 549.108 | 46.000 | 2018824 / 104976384 / 5050 | 0.037 / 50 | PASS |
| 100 / sustained-continuous | warmup | 150 / 150 / 0 | 1 / 1 | 1.848 / 21.021 | 1132.715 | 125.000 | 2260272 / 108462080 / 10100 | 0.055 / 100 | PASS |
| 100 / sustained-continuous | measured 1 | 150 / 150 / 0 | 1 / 1 | 1.835 / 17.744 | 1131.719 | 266.000 | 2894904 / 110223360 / 10100 | 0.056 / 100 | PASS |
| 100 / sustained-continuous | measured 2 | 150 / 150 / 0 | 1 / 1 | 2.127 / 17.924 | 1109.734 | 187.000 | 6083680 / 116330496 / 10100 | 1.220 / 100 | PASS |
| 100 / sustained-continuous | measured 3 | 150 / 150 / 0 | 1 / 1 | 1.806 / 17.613 | 1132.012 | 141.000 | 1384384 / 119107584 / 10100 | 0.051 / 100 | PASS |
| 250 / sustained-continuous | warmup | 169 / 168 / 0 | 1 / 1 | 5.136 / 19.235 | 3166.723 | 297.000 | 2438424 / 119902208 / 25750 | 1.136 / 250 | PASS |
| 250 / sustained-continuous | measured 1 | 166 / 166 / 0 | 1 / 1 | 5.603 / 18.448 | 3162.542 | 265.000 | 2886160 / 121077760 / 25750 | 2.001 / 250 | PASS |
| 250 / sustained-continuous | measured 2 | 169 / 168 / 0 | 1 / 1 | 2.321 / 18.317 | 3193.625 | 266.000 | 5952744 / 132907008 / 25750 | 2.711 / 250 | PASS |
| 250 / sustained-continuous | measured 3 | 168 / 168 / 0 | 1 / 1 | 6.038 / 76.808 | 3136.881 | 453.000 | 7816216 / 137097216 / 25750 | 3.302 / 250 | PASS |
| 500 / sustained-continuous | warmup | 177 / 177 / 0 | 1 / 1 | 4.267 / 20.201 | 6832.388 | 469.000 | 18128992 / 162131968 / 51500 | 0.232 / 500 | PASS |
| 500 / sustained-continuous | measured 1 | 176 / 176 / 0 | 1 / 1 | 9.551 / 30.392 | 3718.897 | 1406.000 | 26828024 / 174243840 / 51500 | 3.939 / 500 | PASS |
| 500 / sustained-continuous | measured 2 | 176 / 176 / 0 | 1 / 1 | 4.307 / 21.234 | 6773.890 | 812.000 | 725768 / 174338048 / 51500 | 3.950 / 500 | PASS |
| 500 / sustained-continuous | measured 3 | 177 / 176 / 0 | 1 / 1 | 5.184 / 21.823 | 6667.833 | 1031.000 | 6418752 / 174178304 / 51500 | 2.146 / 500 | PASS |
| 1000 / sustained-continuous | warmup | 762 / 762 / 0 | 1 / 1 | 15.571 / 40.862 | 17832.060 | 8329.000 | 22467272 / 232988672 / 103000 | 8.930 / 1000 | PASS |
| 1000 / sustained-continuous | measured 1 | 767 / 767 / 0 | 1 / 1 | 18.548 / 35.160 | 17964.295 | 7657.000 | 56735336 / 285708288 / 103000 | 16.145 / 1000 | PASS |
| 1000 / sustained-continuous | measured 2 | 767 / 767 / 0 | 1 / 1 | 16.202 / 37.224 | 17938.432 | 7484.000 | 14566488 / 304930816 / 103000 | 9.348 / 1000 | PASS |
| 1000 / sustained-continuous | measured 3 | 765 / 765 / 0 | 1 / 1 | 15.390 / 32.817 | 19603.711 | 6500.000 | 40386392 / 304680960 / 103000 | 8.704 / 1000 | PASS |
| 1000 / continuous-four-small-rooms | measured 1 | 810 / 809 / 1 | 5 / 4 | 15.481 / 23.265 | 16187.346 | 6798.000 | 61214200 / 312770560 / 115605 | 5.181 / 1125 | PASS |

Cross-room detail, retained separately for all four small rooms while the 1,000-account room remains busy:

| Room accounts | Phase | Eligible / fresh / starved | Required deliveries | Delivery median / p95 / p99 / maximum ms | Authority renewals during activity |
|---:|---|---|---:|---|---:|
| 1000 | measured 1 | 1000 / 1000 / 0 | 578999 | 46.487 / 52.553 / 61.710 / 74.336 | 1 |
| 10 | measured 1 | 10 / 10 / 0 | 170 | 37.962 / 45.474 / 45.512 / 45.516 | 1 |
| 25 | measured 1 | 25 / 25 / 0 | 625 | 32.218 / 47.528 / 47.708 / 47.838 | 1 |
| 40 | measured 1 | 40 / 40 / 0 | 1319 | 46.755 / 48.066 / 48.204 / 48.277 | 1 |
| 50 | measured 1 | 50 / 50 / 0 | 1700 | 46.715 / 47.767 / 47.893 / 47.964 | 1 |

The native producer uses a three-second per-source target with bounded catch-up batches of at most 32. Actual timer batching, callback labels and source spacing remain in JSON. Normal authority refresh and hard authority replacement can abandon a pass; completed/abandoned diagnostics distinguish those cancellations from accepted-positive-input starvation. The queue remains one coalesced intent per room and at most four active jobs. In the matrix all sources are continuously eligible: none is removed from the denominator to manufacture zero starvation. The 9.3-second checkpoint and final primary live state include first, middle and final viewers through the complete all-viewer coverage.

Fail-closed admission provenance: 34 denied inputs, each independently proven by the exact branch and current bounds.

| Accounts/scenario | Phase | Rejected / branch-specific count / captured records | Every denial exactly proven | Snapshot age min/max ms | Snapshot remaining minimum ms |
|---|---|---|---|---|---:|
| 500 / sustained-continuous | measured 1 | 5 / 5 / 5 | true | 13.000 / 14.000 | 44986.000 |
| 1000 / sustained-continuous | warmup | 9 / 9 / 9 | true | 24.000 / 25.000 | 44975.000 |
| 1000 / sustained-continuous | measured 1 | 6 / 6 / 6 | true | 16.000 / 17.000 | 44983.000 |
| 1000 / sustained-continuous | measured 2 | 6 / 6 / 6 | true | 18.000 / 19.000 | 44981.000 |
| 1000 / continuous-four-small-rooms | measured 1 | 8 / 8 / 8 | true | 18.000 / 19.000 | 44981.000 |

Every permitted denial must be `NOT_AVAILABLE`, increment the exact fresh-cache-indexing branch scalar by one, and retain a current canonical source, live session/room bounds, an active matching grant, both consents and a fresh snapshot. Per-denial elapsed time, fictional room/source index, before/after counter and snapshot age/remaining bound are retained in JSON, together with numeric source-session, optional source-access, grant-session and optional snapshot-expiry remaining bounds (`null` means an absent optional bound). Accepted counts and denial counts remain separate. The source stays in the eligible viewer denominator; zero live gaps and successful required renewals demonstrate that these brief admissions did not manufacture the zero-starvation result. Any rate/capacity denial, expired bound or unproven denial fails the final evidence guard.

Every final captured warmup and measured instrumented callback was below the 20ms scheduling aim. This observation is specific to these controlled windows, not a worst-case production bound.

**Final histogram outlier:** 250 accounts, measured sample 3, recorded 76.808ms at 10ms histogram resolution. Its timed callback maximum was 6.038ms, manager lifetime maximum 6.014ms and whole input-driver maximum 0.316ms; 0 authority renewals occurred in that window. Required delivery stayed within 79.702ms, with 0 starved viewers and 0ms expiry gap. The histogram stores no stack or correlated timestamps. It cannot identify the pause cause; GC, OS scheduling, JIT, or observer/runtime work cannot be assigned without a trace. Timer scheduling delay differs from callback execution duration. No repeated run removes or replaces this observation. This is separate from the earlier 63.239ms cold-warmup synchronous outlier retained below.

Fresh identical-final-harness baseline observations:

| Scenario | Phase | Fresh / starved / never served | Requiring updates / served | Max required delay ms | Cleanup |
|---|---|---|---|---:|---|
| sustained-continuous | measured 1 | 0 / 1000 / 1000 | 1000 / 0 | 35988.412 | PASS |
| continuous-four-small-rooms | measured 1 | 1125 / 0 / 0 | 1125 / 1125 | 2708.800 | PASS |

The single-room baseline emitted no fresh frame for 1000 eligible viewers during input, reached a 31079ms expiry gap and 35988.412ms required-update delay. After input stopped, a separate 23.640ms quiet settlement produced 1000 fresh viewers; that is a failed live result, not a liveness pass. The old module lacks the new pass/branch counters. Its acceptance-stamp oracle is a conservative older bound; direct observed fresh-frame/expiry-gap evidence independently reproduces the defect.

The mixed-room baseline is different: all 1125 viewers received fresh frames, with 0 starved and 0ms expired-frame gap. It still failed the one-second required-delivery target: median 2681.763ms, p95 2703.717ms, p99 2708.130ms and maximum 2708.800ms. This result is reported as excessive required-update latency, not starvation.



**Retained pre-precision matrix:** `sustained-native-after-spec.json` completed with 6/6 passing scenario/size records and 0 samples with starvation. Primary maximum required-update delay was 93.982ms and maximum synchronous callback 19.413ms. Cross-room live coverage retained all 1,125 viewers. Its recorded zero-gap/cleanup results remain visible, but this matrix does not qualify final release evidence. The first oracle read wall time in the acknowledgement and could overstate an accepted source's deadline; its nonzero rejection counts (16, 6, 12, 7 across affected windows) also lacked exact per-denial provenance. A small timestamp difference could create a false target lasting additional coalesced passes, so its latency error is not assumed bounded by the clock difference. The final harness uses the manager-recorded acceptance stamp and structured denial evidence, then reruns the same complete workload under fresh filenames. Lower precise-oracle latencies are not presented as a production optimisation comparison against this earlier method. No prior output was overwritten or relabelled.

All three fresh phases ran on v24.10.0, win32 10.0.19045/x64, Intel(R) Xeon(R) W-2135 CPU @ 3.70GHz, 12 logical CPUs, with identical final entrypoint/harness hash `982c85b029fcd9c9b4904633783684686fab6d7a16be122ad05f0c22b8b5d323`, one warmup and three measured executions per record. The original TS-CHAT-011 runtime is preserved from `9acc0fb7f3274986a11f145ef21bc6a76d06b1a9` (module SHA-256 `2319eed724f198c7a6c2c0263148bac3ee1723cf5b25615777cd4a759229ec63`); 011A is `d0f03f33ee894735e614b3772c1f23a0843ea428`. These new commands measure the final source; the initial burst pair below remains historical to the development of this ticket.

| Fully-active 500 accounts | Original TS-CHAT-011 | Final corrective source | Reduction |
|---|---:|---:|---:|
| Processing median | 2131.419ms | 6.334ms | 99.703% |
| Median retained viewer projection bytes | 16686110 | 45500 | 99.727% |

The retained-byte measure counts exact bounded viewer `projection`/`fingerprint` UTF-8 strings rather than treating noisy whole-process heap differences as the storage reduction. Final source retains the shared room calculation; it does not restore one full source population per viewer.

011A preservation, fully-active records from each 112-record matrix:

| Accounts | 011A median ms | Final median ms | Absolute delta ms | 011A / final retained bytes | Final maximum synchronous ms |
|---:|---:|---:|---:|---|---:|
| 3 | 0.183 | 0.204 | 0.020 | 261 / 261 | 0.117 |
| 10 | 0.275 | 0.281 | 0.006 | 870 / 870 | 0.149 |
| 25 | 0.457 | 0.432 | -0.025 | 2225 / 2225 | 0.238 |
| 50 | 0.828 | 0.801 | -0.026 | 4450 / 4450 | 0.464 |
| 100 | 1.338 | 1.266 | -0.072 | 8900 / 8900 | 0.711 |
| 250 | 3.222 | 3.145 | -0.078 | 22750 / 22750 | 1.291 |
| 500 | 6.277 | 6.334 | 0.057 | 45500 / 45500 | 2.763 |
| 1000 | 13.833 | 12.545 | -1.289 | 91000 / 91000 | 5.807 |

Before/final correctness records: 112/112 and 112/112. All record cleanup states: PASS. Largest measured final synchronous callback across all scenarios: 10.513ms. The following fully-active medians increased and remain visible rather than supporting a blanket speedup claim: 3 accounts, +0.020ms (11.075%); 10 accounts, +0.006ms (2.180%); 500 accounts, +0.057ms (0.911%). Three measured samples are a controlled preservation check; their nearest-rank p95/p99 equals the maximum and does not establish production tail behaviour. Full sparse/dense-block, hidden, multi-device, multi-room, security and teardown record details remain in the raw 112-record outputs.

### Scheduler correction and ownership

Accepted positive starts and refreshes no longer invalidate a finite authorised pass. They retain its work identity and coalesce one follow-up using the existing pending/ready room indexes. Further positive edits update that one dirty intent rather than adding a per-packet queue. On completion, pending work receives a fresh work object, generator and initial deadline; it cannot inherit a completed generator or its old minimum deadline. New source contributions that were not in the captured pass are evaluated by the follow-up.

Each pass captures finite activity membership. During current-source validation it copies readonly source/order/deadline facts into the shared calculation before yielding. Later positive refreshes cannot change an already captured recovery order or extend its captured expiry. Account deduplication, approved labels, shared ordering, indexed bilateral exclusions and the exceptional recovery-floor tree remain the 011A design. There is no full participant population retained or sorted independently per viewer.

The admission path now takes one canonical timestamp for both `stamp.acceptedAt` and the source's eight-second activity bound, retaining the same session, room and authority caps. This removes a later wall-clock read between those two facts. The final measurement oracle derives the accepted deadline from that exact stamp rather than sampling time after the acknowledgement.

The ordinary room permission response also preserves typing work when `canSend` and `visibilityKey` are unchanged and session/room authority bounds do not shorten. Previously, an unchanged successful check could cancel a yielded pass just like a typing refresh. Changed posting/visibility state or a shorter session/room bound still fences work before the replacement becomes observable. This does not change the permission query, its queue, the fixed occupancy renewal schedule or the authority decision.

| Change | Scheduling and safety consequence |
|---|---|
| Accepted positive start or refresh | Finish the current finite pass and coalesce one fresh follow-up. |
| Unchanged ordinary permission response or longer authority bound | Preserve the safe finite pass; keep existing authority-query ownership. |
| Changed permission visibility/posting state or shorter authority bound | Fence the old pass before the new policy becomes observable. |
| Stop, hide or final source departure | Remove the contribution and supersede obsolete work. |
| View resynchronisation or recovery-floor change | Retain hard supersession; old facts cannot cross a new lifecycle fence. |
| Cache or canonical policy metadata replacement | Supersede work before it can publish from obsolete authority. |
| User/session/room/security invalidation | Retain immediate work replacement and existing denied-grant tombstones. |
| Source, room, session or policy deadline | Discard expired facts and prompt an authorised replacement. |
| Shutdown | Cancel queued/current work, shared timers and the native continuation; clear indexes and viewer projection strings. |

The manager still permits at most four active room jobs, round-robin processing, 512 generator units with an eight-millisecond check budget, two shared timeout handles and one event-loop continuation. Those are cooperative scheduling budgets, not a hardware-independent latency guarantee. There is no per-participant interval or unbounded microtask chain. The existing 20,000 global source, 1,000 distinct account and 2,000 authority-candidate bounds are unchanged.

Three scalar diagnostic counters record started, completed and abandoned publication passes. Started means a generator entered the running set; completed means it exhausted; abandoned means it was cancelled or superseded before exhaustion. A pass is settled once. These are pass counters, not per-viewer delivery promises or retained activity history. During activity, started equals completed plus abandoned plus active; after shutdown every started pass is settled.

One further scalar, `authorityIndexRejections`, identifies the existing fail-closed `NOT_AVAILABLE` branch when a matching source encounters the fresh authority cache before its index is ready. It adds no decision, lookup, event, queue or retained per-source history. The native harness records fictional per-denial timing and bounds separately so ordinary authority reindexing can be distinguished from a rate/capacity denial or a missed live viewer renewal.

Capturing a finite source array and scalar facts adds O(S) work/storage per shared pass. Ordinary unblocked calculation remains O(S + A log A + V). With blocks it additionally visits E cached exclusion entries across viewer subscriptions; duplicate tabs can repeat those exclusions. Recovery floors retain the existing shared source/floor sweep and count/minimum tree. The full 011A complexity qualification, including inactive cached members/grants and dense-block worst cases, remains applicable; 011B does not claim constant-time dense filtering.

### Privacy, expiry and previous corrections

Hard authority and removal fences are unchanged. Work/cache identity is checked between generator steps and after reentrant emission. Current viewer subscription, read access, session, membership/admission and posting/consent requirements remain server-derived. Bilateral blocks, explicit default-off presence plus typing consent, own-account exclusion and account deduplication still precede names, counts, revisions and deadlines.

An account's deadline remains the latest among its legitimate post-floor device sources. The combined frame remains capped by the earliest permitted account, viewer session, room and policy deadline, including unnamed additional participants. A newer positive edit does not retroactively extend a captured frame. The existing client still rejects expired/out-of-order frames, clears locally after a lost correction and removes obsolete screen-reader wording immediately while retaining announcement coalescing/pacing.

The initial independent continuous privacy batch uses actual 1,000-account manager fixtures and real client controllers for lost-correction/device cases. It covers Reentrant consent invalidation after an emitted batch while positive input continues; Bilateral block snapshot replacing a yielded population, without removing unrelated authorized audience; Typing consent withdrawal; Room presence withdrawal; Posting authority withdrawal; Membership withdrawal; Exact hidden metadata equality with actual viewer calculation completion; Independent shortened peer session deadline and dropped correction using real client; Room lifecycle expiry; Canonical snapshot freshness expiry; First device expiry preserves legitimate second device; final source expiry clears despite lost correction; Recovery-floor source-order/deadline immutability and later legitimate edit follow-up.

The final focused command in that initial batch recorded 12/12 passed, 0 failed, 0 skipped, exit 0, 1.896s wall. The original-specification expansion above contains 19 privacy cases; the final unified repository run is authoritative for its qualification. All fixture cleanup assertions run even on failure. The initial hook-trigger fixture failure is retained separately; its trigger was corrected to create a real visible count change.

Hidden-metadata equality is accompanied by proof that at least 1,000 viewer calculations actually completed. A starved scheduler cannot masquerade as a successful no-change privacy test.

CHAT-R11 navigation, R12 hidden metadata, R13 fixed occupancy renewal, R14 visibility recovery, R15 shutdown ownership, R16 projection efficiency, R17 expiry/announcement safety and R18 complete private typing regression remain covered by fresh or explicitly scoped validation below. No typing/occupancy wire contract, privacy migration, dependency or production configuration is changed.

### Initial 12-second native experiments

The native benchmark uses the real selected manager and controlled fictional authenticated-source authority. It schedules staggered accepted input on real timers and lets real `setImmediate` continuations compete with that traffic. Viewer usability is sampled while input remains active; a final quiet drain cannot manufacture a successful liveness result. Construction, initial confirmation and cleanup are separated from the measured activity period. The benchmark records native timer cadence, admissions/suppression, viewer freshness, outgoing rate, CPU/heap, bounded retained strings, callback/event-loop delays and final resource counts.

Reproduce with Node 24, locked dependencies and fresh evidence filenames:

```text
npm run perf:chat-typing -- --continuous --sizes 50,100,250,500 --seconds 9 --iterations 3 --warmup 1 --output dist/ts-chat-011b/my-native-matrix.json
npm run perf:chat-typing -- --continuous --sizes 1000 --seconds 36 --iterations 3 --warmup 1 --output dist/ts-chat-011b/my-native-primary.json
```

The validation workspace retains the immutable baseline runtime under that ignored directory. On a fresh checkout, materialise the reviewed commit's `realtime/src` and `shared` trees into an additional ignored directory, preserving their relative layout. For example, these PowerShell commands create a separate fresh directory and avoid piping binary archive data through the shell:

```powershell
New-Item -ItemType Directory -Path dist/ts-chat-011b/reproduce-baseline -ErrorAction Stop
git archive --format=tar --output=dist/ts-chat-011b/reproduce-baseline/source.tar d0f03f33ee894735e614b3772c1f23a0843ea428 realtime/src shared
tar -xf dist/ts-chat-011b/reproduce-baseline/source.tar -C dist/ts-chat-011b/reproduce-baseline
```

Pass its `realtime/src/messaging/room-typing.ts` path to `--module` for a baseline comparison. This does not check out another branch or replace current source. The benchmark rejects existing output filenames, and a qualifying before/after comparison requires identical final harness hashes and configurations. No database or external service is used by this manager benchmark. The following initial 12-second results used the separately captured earlier harness; their hashes and exact command invocations remain in the evidence appendix, and they are not relabelled as the final 36-second matrix.

Recorded environment: v24.10.0, win32 10.0.19045/x64, Intel(R) Xeon(R) W-2135 CPU @ 3.70GHz, 12 logical CPUs. Both phases used one identical harness (SHA-256 `63fb4924b39633dc4a44c46f68507b76133aca7f18d24c59fa308448531ce4c0`), sizes `1000`, 12s accepted-input windows, 1 warmup and 3 measured executions per size. Each fresh fixture first obtained authority/initial publication, then waited 3000ms so source refreshes respected the existing admission budget. This setup is excluded from the measured activity window. Activity observations run every 50ms.

| Phase | Accounts | Measured run | Fresh viewers | Ever starved | Never freshly served | Rejected input | Outgoing events/s | CPU user+system ms | Max synchronous ms | Max event-loop delay ms | Cleanup |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Starting baseline | 1000 | 1 | 0 | 1000 | 1000 | 0 | 0.000 | 1750.000 | 4.528 | 20.464 | PASS |
| Starting baseline | 1000 | 2 | 0 | 1000 | 1000 | 0 | 0.000 | 1251.000 | 7.277 | 22.757 | PASS |
| Starting baseline | 1000 | 3 | 0 | 1000 | 1000 | 0 | 0.000 | 905.000 | 6.662 | 22.184 | PASS |
| Corrected | 1000 | 1 | 1000 | 0 | 0 | 0 | 16810.960 | 2516.000 | 6.309 | 22.774 | PASS |
| Corrected | 1000 | 2 | 1000 | 0 | 0 | 0 | 16629.350 | 3187.000 | 8.600 | 24.183 | PASS |
| Corrected | 1000 | 3 | 1000 | 0 | 0 | 0 | 16331.056 | 2297.000 | 8.242 | 24.723 | PASS |

Baseline record outcomes: 0 pass / 1 fail; 4 warmup/measured samples retained. Corrected record outcomes: 1 pass / 0 fail; 4 total samples retained. Warmups remain separately identifiable in the JSON and are not silently substituted for measured samples. Measured duration is fixed workload time, so a shorter wall duration is not treated as a speedup when the old implementation failed to serve viewers.

Retained projection bytes count exact live-viewer `projection` and `fingerprint` UTF-8 strings, not V8 object/string layout. Heap/RSS values include runtime, harness and GC noise. Event-loop histogram resolution is 10ms; its latency is distinct from timed synchronous manager callbacks. Callback timing includes packet admission and scheduled manager callbacks, not real network delivery. Admitted/rejected input and any expired-frame gap are retained per sample.

Across the 3 corrected measured runs, maximum instrumented synchronous callback was 8.600ms and maximum event-loop histogram latency was 24.723ms. CPU includes the input driver and frame sampler in the same Node process; it does not isolate Socket.IO or network cost.

**Observed cold-warmup outlier:** one corrected warmup recorded a 63.239ms synchronous callback and 79.364ms event-loop histogram latency. It retained 1000 fresh eligible viewers, 0 starved viewers, 0ms expired-frame gap and 1924ms minimum validity margin. This exceeds the 20ms scheduling aim and the 50ms investigation threshold. Existing untagged callback timing does not identify its detailed cause; no GC, operating-system or specific internal operation attribution is claimed. The observation is retained as a tail-latency limitation requiring profiling before a production latency/capacity guarantee. A claim that every corrected callback was below 20ms would be false.

Read-only source/measurement analysis (`continuous-outlier-analysis.json`) confirms the maximum occurred inside the live warmup after setup and explicit GC; deep post-window projection assertions and cleanup were excluded. The clock aggregates individual positive starts with manager timer/immediate callbacks without retaining their kind or timestamp. Its maximum therefore cannot identify the offending operation. The independent whole-driver maximum was 63.876ms with maximum batch 23 and 62.995ms input lag; aggregate maxima do not prove those events overlapped. Native manager-pump-only timing was not persisted, so burst timing cannot attribute this separate native observation.

| Phase (measured samples only) | Accounts | Median retained projection bytes | Maximum expired frame gap ms | Maximum observed input lag ms | All observations before input stopped | All resources zero |
|---|---:|---:|---:|---:|---|---|
| Starting baseline | 1000 | 103000 | 7093.000 | 19.279 | true | true |
| Corrected | 1000 | 103000 | 0.000 | 17.349 | true | true |

The native driver targets the configured average cadence using bounded rolling-deadline catch-up (at most 32 edits per callback). Windows timer granularity can group edits, so this is explicitly an OS-batched target of approximately 333 edits/second at 1,000 accounts, not a claim that every native arrival occurred exactly 3ms apart. The separate deterministic interleaving supplies that exact scheduling case.

| Phase | Accounts | Run | Attempted / expected | Accepted / rejected | Maximum batch | Maximum driver callback ms | Steady per-source refresh min/max ms | First source refresh maximum ms |
|---|---:|---:|---|---|---:|---:|---|---:|
| Starting baseline | 1000 | 1 | 3999 / 4000 | 3999 / 0 | 6 | 0.487 | 2984.559 / 3015.289 | 6078.000 |
| Starting baseline | 1000 | 2 | 3997 / 4000 | 3997 / 0 | 7 | 0.681 | 2984.265 / 3015.319 | 6073.000 |
| Starting baseline | 1000 | 3 | 3996 / 4000 | 3996 / 0 | 7 | 0.503 | 2983.872 / 3015.218 | 6074.000 |
| Corrected | 1000 | 1 | 3998 / 4000 | 3998 / 0 | 6 | 0.771 | 2984.796 / 3015.328 | 6070.000 |
| Corrected | 1000 | 2 | 4000 / 4000 | 4000 / 0 | 6 | 0.535 | 2984.659 / 3015.355 | 6066.000 |
| Corrected | 1000 | 3 | 4000 / 4000 | 4000 / 0 | 6 | 0.757 | 2983.459 / 3016.262 | 6068.000 |

The first native driver pair (`continuous-native-before.json` / `continuous-native-after.json`) is retained as failed measurement evidence. A one-timeout-per-edit producer achieved only 994-1780 edits per 12s against the configured 4,000 target, with maximum input lag 9022.363ms. That under-driving let source activity expire; the corrected manager's 25ms maximum observed gap is not called a pass. The producer was corrected. The fresh-named identical-harness pair above supplies valid initial 12-second measurement evidence; it does not substitute for the final original-specification matrix. Old data and nonzero exits were not overwritten. No production change was used to hide the producer failure.

These are manager-level measurements, not 1,000 browser contexts, real Socket.IO network throughput or a production capacity guarantee. Timer granularity and runtime/GC noise are reported rather than hidden. A native workload in which the old implementation happens to finish between real timer callbacks must be reported honestly; the deterministic adversarial interleaving separately establishes the reproduced defect.

### Initial burst performance preservation

The existing 14-scenario/eight-size benchmark drains scheduled work between finite transitions. It remains useful for projection cost, block filtering, resources and the previous performance corrections, but that quiet-drain pattern did not establish sustained liveness. Fresh preservation runs compare the 011A baseline and current manager under one identical harness. Historical 011A/011 results remain linked, not reused as new 011B measurements.

| Fully active accounts | Starting baseline median ms | Corrected median ms | Baseline retained bytes | Corrected retained bytes | Corrected max synchronous ms | Correctness | Cleanup |
|---:|---:|---:|---:|---:|---:|---|---|
| 3 | 0.215 | 0.205 | 261 | 261 | 0.106 | PASS | PASS |
| 10 | 0.302 | 0.531 | 870 | 870 | 0.298 | PASS | PASS |
| 25 | 0.472 | 0.459 | 2225 | 2225 | 0.252 | PASS | PASS |
| 50 | 0.777 | 0.789 | 4450 | 4450 | 0.466 | PASS | PASS |
| 100 | 1.381 | 1.338 | 8900 | 8900 | 0.886 | PASS | PASS |
| 250 | 3.409 | 3.288 | 22750 | 22750 | 1.584 | PASS | PASS |
| 500 | 6.479 | 6.154 | 45500 | 45500 | 2.682 | PASS | PASS |
| 1000 | 14.193 | 13.925 | 91000 | 91000 | 6.079 | PASS | PASS |

Both fresh phases use unchanged burst harness SHA-256 `bcb05fe71ddc990dff6a2b84f4bc62b0350263aa569d162ff160802ccd810a94`, one warmup and three measured samples per scenario/size. Starting-baseline outcomes: 112/112 passing scenario-size records; corrected outcomes: 112/112. Maximum measured synchronous callback across all corrected scenarios: 13.601ms. These finite, drain-between-transition results establish preservation of the existing shared projection and safety behavior, not the sustained-liveness result by themselves.

Retained-byte observations use the exact same bounded viewer strings as the original benchmark. The correction adds a shared finite source list and scalar fact copies; it does not restore per-viewer full-population serialization. The continuous workload legitimately emits updates that the starved baseline never delivered, so successful service must not be presented as a reduction in useful-work CPU cost.

Small-room timing varied: the 10-account fully-active median increased from 0.302ms to 0.531ms (0.230ms absolute increase). The table retains that increase. Three measured samples support this controlled median; nearest-rank p95 equals the maximum and does not establish production tail latency.

### Fresh validation commands and browser runs

| Command | Passed | Failed | Skipped | Cancelled | Exit | Duration | Scope/evidence |
|---|---:|---:|---:|---:|---:|---|---|
| `node --expose-gc --import tsx benchmarks/chat-room-typing.ts --module realtime/src/messaging/room-typing.ts --sizes 3,10,25,50,100,250,500,1000 --iterations 3 --warmup 1 --label corrected-burst --output dist/ts-chat-011b/burst-after-final-matrix.json` | n/a | n/a | n/a | n/a | 0 | 11.863s wall | burst-after-final-matrix |
| `node --expose-gc --import tsx benchmarks/chat-room-typing.ts --module dist/ts-chat-011b/baseline/realtime/src/messaging/room-typing.ts --sizes 3,10,25,50,100,250,500,1000 --iterations 3 --warmup 1 --label reviewed-d0-burst --output dist/ts-chat-011b/burst-before-final-matrix.json` | n/a | n/a | n/a | n/a | 0 | 11.150s wall | burst-before-final-matrix |
| `node --import tsx --test --test-reporter=tap dist/ts-chat-011b/continuous-baseline-current-definition.test.ts` | 0 | 1 | 0 | 0 | 1 | 1.026s wall | continuous-baseline-valid-frame.command.json |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-continuous.test.ts` | 0 | 1 | 0 | 0 | 1 | 0.911s wall | continuous-before.command.json |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-continuous.test.ts` | 1 | 0 | 0 | 0 | 0 | 3.385s wall | continuous-candidate-valid-frame.command.json |
| `npm exec -- eslint tests/realtime-room-typing-continuous.test.ts benchmarks/chat-room-typing-continuous.ts` | n/a | n/a | n/a | n/a | 0 | 6.450s wall | continuous-final-lint |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-continuous.test.ts` | 5 | 0 | 0 | 0 | 0 | 23.100s wall | continuous-final-tests |
| `npm run realtime:typecheck` | n/a | n/a | n/a | n/a | 0 | 8.930s wall | continuous-final-types |
| `npm exec -- eslint benchmarks/chat-room-typing-continuous.ts` | n/a | n/a | n/a | n/a | 0 | 5.773s wall | continuous-harness-lint |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 0 | 5.736s wall | continuous-harness-types |
| `node --expose-gc --import tsx benchmarks/chat-room-typing-continuous.ts --module realtime/src/messaging/room-typing.ts --sizes 1000 --seconds 12 --iterations 3 --warmup 1 --label corrected-final --output dist/ts-chat-011b/continuous-native-after-v2.json` | n/a | n/a | n/a | n/a | 0 | 60.773s wall | continuous-native-after-v2 |
| `node --expose-gc --import tsx benchmarks/chat-room-typing-continuous.ts --module realtime/src/messaging/room-typing.ts --sizes 1000 --seconds 12 --iterations 3 --warmup 1 --label corrected-final --output dist/ts-chat-011b/continuous-native-after.json` | n/a | n/a | n/a | n/a | 1 | 60.739s wall | continuous-native-after |
| `node --expose-gc --import tsx benchmarks/chat-room-typing-continuous.ts --module dist/ts-chat-011b/baseline/realtime/src/messaging/room-typing.ts --sizes 1000 --seconds 12 --iterations 3 --warmup 1 --label reviewed-d0-baseline --output dist/ts-chat-011b/continuous-native-before-v2.json` | n/a | n/a | n/a | n/a | 1 | 60.831s wall | continuous-native-before-v2 |
| `node --expose-gc --import tsx benchmarks/chat-room-typing-continuous.ts --module dist/ts-chat-011b/baseline/realtime/src/messaging/room-typing.ts --sizes 1000 --seconds 12 --iterations 3 --warmup 1 --label reviewed-d0-baseline --output dist/ts-chat-011b/continuous-native-before.json` | n/a | n/a | n/a | n/a | 1 | 60.824s wall | continuous-native-before |
| `node --expose-gc --import tsx benchmarks/chat-room-typing-continuous.ts --sizes 1000 --seconds 9 --warmup 0 --iterations 1 --label driver-candidate --output dist/ts-chat-011b/continuous-native-driver-candidate.json` | n/a | n/a | n/a | n/a | 0 | 12.530s wall | continuous-native-driver-candidate |
| `npm exec -- eslint benchmarks/chat-room-typing-continuous.ts` | n/a | n/a | n/a | n/a | 0 | 5.744s wall | continuous-native-driver-lint |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 0 | 5.658s wall | continuous-native-driver-types |
| `node --expose-gc --import tsx benchmarks/chat-room-typing-continuous.ts --module realtime/src/messaging/room-typing.ts --sizes 3 --seconds 9 --iterations 1 --warmup 0 --label development-native-smoke --output dist/ts-chat-011b/continuous-native-smoke.json` | n/a | n/a | n/a | n/a | 0 | 12.559s wall | continuous-native-smoke |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 0 | 5.289s wall | continuous-source-types |
| `npm run chat:test:db` | 347 | 0 | 0 | 0 | 0 | 137.025s wall | final-chat-test-db |
| `npm run chat:typecheck` | n/a | n/a | n/a | n/a | 0 | 39.777s wall | final-chat-typecheck |
| `npm run lint` | n/a | n/a | n/a | n/a | 0 | 77.079s wall | final-lint |
| `npm run messaging:test:db` | 269 | 0 | 0 | 0 | 0 | 209.643s wall | final-messaging-test-db |
| `npm run messaging:typecheck` | n/a | n/a | n/a | n/a | 0 | 33.695s wall | final-messaging-typecheck |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 0 | 20.611s wall | final-perf-typecheck |
| `npm run messaging:test:typing` | 17 | 2 | 0 | 0 | 1 | 525.049s wall | final-private-typing |
| `npm run realtime:build` | n/a | n/a | n/a | n/a | 0 | 4.396s wall | final-realtime-build |
| `npm run realtime:client:typecheck` | n/a | n/a | n/a | n/a | 0 | 29.162s wall | final-realtime-client-typecheck |
| `npm run realtime:test:db` | 94 | 4 | 0 | 0 | 1 | 40.125s wall | final-realtime-test-db |
| `npm run realtime:typecheck` | n/a | n/a | n/a | n/a | 0 | 29.661s wall | final-realtime-typecheck |
| `npm test -- --test-concurrency=2` | 2201 | 0 | 0 | 0 | 0 | 94.412s wall | final-unit |
| `npm run build` | n/a | n/a | n/a | n/a | 0 | 12.572s wall | final-web-build |
| `node --import tsx --test --test-concurrency=1 --test-name-pattern=visibility fences\|service shutdown\|9.3-second real-timer\|session expiring after tests/realtime-room-typing-continuous.test.ts tests/realtime-room-typing-continuous-privacy.test.ts tests/realtime-room-typing-authority.test.ts` | 4 | 0 | 0 | 0 | 0 | 5.944s wall | fullspec-corrected-oracles-v2 |
| `node --import tsx --test --test-concurrency=1 tests/realtime-room-typing-continuous.test.ts tests/realtime-room-typing-continuous-privacy.test.ts tests/realtime-room-typing-authority.test.ts` | 36 | 2 | 0 | 0 | 1 | 67.770s wall | fullspec-progress-v1 |
| `node node_modules/eslint/bin/eslint.js tests/realtime-room-typing-continuous.test.ts tests/realtime-room-typing-continuous-privacy.test.ts tests/realtime-room-typing-authority.test.ts` | n/a | n/a | n/a | n/a | 0 | 4.915s wall | fullspec-test-lint-final |
| `node node_modules/typescript/bin/tsc --noEmit -p realtime/tsconfig.test.json` | n/a | n/a | n/a | n/a | 0 | 5.688s wall | fullspec-test-types-final |
| `node node_modules/typescript/bin/tsc --noEmit -p realtime/tsconfig.test.json` | n/a | n/a | n/a | n/a | 0 | 5.937s wall | fullspec-test-types-v1 |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-continuous-privacy.test.ts` | 12 | 0 | 0 | 0 | 0 | 1.763s wall | privacy-expanded.command.json |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-continuous-privacy.test.ts` | 12 | 0 | 0 | 0 | 0 | 1.896s wall | privacy-final.command.json |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-continuous-privacy.test.ts` | 4 | 1 | 0 | 0 | 1 | 0.979s wall | privacy-initial.command.json |
| `node node_modules/eslint/bin/eslint.js tests/realtime-room-typing-continuous-privacy.test.ts` | n/a | n/a | n/a | n/a | 0 | 4.394s wall | privacy-lint-final.command.json |
| `node node_modules/eslint/bin/eslint.js tests/realtime-room-typing-continuous-privacy.test.ts` | n/a | n/a | n/a | n/a | 1 | 4.853s wall | privacy-lint.command.json |
| `node node_modules/typescript/bin/tsc -p realtime/tsconfig.test.json` | n/a | n/a | n/a | n/a | 0 | 5.921s wall | privacy-types.command.json |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing.test.ts tests/realtime-room-typing-authority.test.ts tests/realtime-room-typing-scheduling.test.ts tests/chat-typing-expiry-regression.test.ts tests/realtime-room-occupancy.test.ts tests/realtime-room-occupancy-privacy.test.ts tests/realtime-room-visibility.test.ts tests/realtime-room-messaging.test.ts` | 172 | 0 | 0 | 0 | 0 | 3.328s wall | scheduler-final-focused |
| `node node_modules/eslint/bin/eslint.js realtime/src/messaging/room-typing.ts tests/realtime-room-typing-scheduling.test.ts` | n/a | n/a | n/a | n/a | 0 | 4.950s wall | scheduler-final-lint |
| `node node_modules/eslint/bin/eslint.js realtime/src/messaging/room-typing.ts tests/realtime-room-typing-scheduling.test.ts` | n/a | n/a | n/a | n/a | 0 | 4.312s wall | scheduler-lint-current |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-scheduling.test.ts` | 10 | 0 | 0 | 0 | 0 | 0.990s wall | scheduler-structural-current |
| `npm run realtime:typecheck` | n/a | n/a | n/a | n/a | 2 | 8.247s wall | scheduler-types-current |
| `npm run perf:chat-typing -- --module realtime/src/messaging/room-typing.ts --sizes 3,10,25,50,100,250,500,1000 --scenarios all --iterations 3 --warmup 1 --label spec-burst-after --output dist/ts-chat-011b/spec-burst-after.json` | n/a | n/a | n/a | n/a | 0 | 11.557s wall | spec-burst-after |
| `npm run perf:chat-typing -- --module dist/ts-chat-011b/baseline/realtime/src/messaging/room-typing.ts --sizes 3,10,25,50,100,250,500,1000 --scenarios all --iterations 3 --warmup 1 --label spec-burst-before --output dist/ts-chat-011b/spec-burst-before.json` | n/a | n/a | n/a | n/a | 0 | 11.274s wall | spec-burst-before |
| `npm run chat:test:db` | 347 | 0 | 0 | 0 | 0 | 108.210s wall | spec-chat-test-db |
| `npm run chat:test:live` | 12 | 0 | 0 | 0 | 0 | 63.368s wall | spec-chat-test-live |
| `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 0 | 47.592s wall | spec-chat-test-occupancy |
| `npm run chat:typecheck` | n/a | n/a | n/a | n/a | 0 | 37.359s wall | spec-chat-typecheck |
| `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 0 | 117.352s wall | spec-group-typing-1 |
| `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 0 | 97.141s wall | spec-group-typing-2 |
| `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 0 | 112.309s wall | spec-group-typing-3 |
| `npm run lint` | n/a | n/a | n/a | n/a | 0 | 74.759s wall | spec-lint |
| `npm run messaging:test:db` | 269 | 0 | 0 | 0 | 0 | 174.367s wall | spec-messaging-test-db |
| `npm run messaging:test:typing` | 19 | 0 | 0 | 0 | 0 | 465.517s wall | spec-messaging-test-typing |
| `npm run messaging:typecheck` | n/a | n/a | n/a | n/a | 0 | 31.601s wall | spec-messaging-typecheck |
| `npm run perf:chat-typing -- --module dist/ts-chat-011a/baseline/realtime/src/messaging/room-typing.ts --sizes 500 --scenarios fully-active --iterations 3 --warmup 1 --label spec-original-500 --output dist/ts-chat-011b/spec-original-500.json` | n/a | n/a | n/a | n/a | 0 | 9.456s wall | spec-original-500 |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 0 | 17.283s wall | spec-perf-typecheck |
| `npm run realtime:build` | n/a | n/a | n/a | n/a | 0 | 3.559s wall | spec-realtime-build |
| `npm run realtime:client:typecheck` | n/a | n/a | n/a | n/a | 0 | 26.490s wall | spec-realtime-client-typecheck |
| `npm run realtime:test:db` | 98 | 0 | 0 | 0 | 0 | 38.189s wall | spec-realtime-test-db |
| `npm run realtime:typecheck` | n/a | n/a | n/a | n/a | 0 | 27.683s wall | spec-realtime-typecheck |
| `npm test -- --test-concurrency=2` | 2222 | 0 | 0 | 0 | 0 | 105.922s wall | spec-unit |
| `npm run build` | n/a | n/a | n/a | n/a | 0 | 12.437s wall | spec-web-build |
| `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing.ts benchmarks/chat-room-typing-continuous.ts` | n/a | n/a | n/a | n/a | 0 | 4.940s wall | sustained-harness-lint-frozen |
| `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing.ts benchmarks/chat-room-typing-continuous.ts` | n/a | n/a | n/a | n/a | 0 | 6.687s wall | sustained-harness-lint-precise |
| `node node_modules/eslint/bin/eslint.js benchmarks/chat-room-typing.ts benchmarks/chat-room-typing-continuous.ts` | n/a | n/a | n/a | n/a | 0 | 4.673s wall | sustained-harness-lint-v1 |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 0 | 5.791s wall | sustained-harness-types-frozen |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 0 | 5.036s wall | sustained-harness-types-precise-final |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 2 | 7.771s wall | sustained-harness-types-precise |
| `npm run perf:typecheck` | n/a | n/a | n/a | n/a | 0 | 5.498s wall | sustained-harness-types-v1 |
| `npm run perf:chat-typing -- --continuous --sizes 50,100,250,500,1000 --seconds 9 --primary-seconds 36 --iterations 3 --warmup 1 --output dist/ts-chat-011b/sustained-native-after-precise-spec.json --label corrected-exact-original-spec` | n/a | n/a | n/a | n/a | 0 | 396.868s wall | sustained-native-after-precise-spec |
| `npm run perf:chat-typing -- --continuous --sizes 50,100,250,500,1000 --seconds 9 --primary-seconds 36 --iterations 3 --warmup 1 --output dist/ts-chat-011b/sustained-native-after-spec.json --label corrected-full-original-spec` | n/a | n/a | n/a | n/a | 0 | 396.500s wall | sustained-native-after-spec |
| `npm run perf:chat-typing -- --continuous --sizes 1000 --primary-seconds 36 --iterations 1 --warmup 0 --module dist/ts-chat-011b/baseline/realtime/src/messaging/room-typing.ts --output dist/ts-chat-011b/sustained-native-before-precise-spec.json --label baseline-d0-exact-original-spec` | n/a | n/a | n/a | n/a | 1 | 79.112s wall | sustained-native-before-precise-spec |
| `npm run perf:chat-typing -- --continuous --sizes 50 --iterations 1 --warmup 0 --no-cross-room --output dist/ts-chat-011b/sustained-native-smoke-small.json --label full-spec-small-smoke` | n/a | n/a | n/a | n/a | 0 | 12.943s wall | sustained-native-smoke-small |

Additional recorded exploratory commands (overlap the suites above):

| Command | Passed | Failed | Skipped | Cancelled | Exit | Duration | Scope/evidence |
|---|---:|---:|---:|---:|---:|---|---|
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-scheduling.test.ts tests/realtime-room-typing.test.ts tests/realtime-room-typing-authority.test.ts tests/chat-typing-expiry-regression.test.ts` | 96 | 0 | 0 | 0 | 0 | 1.014s tool wall | Initial candidate before adding two structural cases and explicit readonly annotation; tool output retained in session history.; Additional scheduler-ledger.json record |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-continuous.test.ts` | 0 | 1 | 0 | n/a | 1 | 2.857s runner | Detector demanded redundant one-second updates. All1000viewers already received214000traffic-window frames. Corrected usability detector is independently rerun against both immutablebaseline and candidate.; Additional continuous-ledger.json record |
| `node --import tsx --test --test-reporter=tap tests/realtime-room-typing-continuous.test.ts` | 5 | 0 | 0 | 0 | 0 | 22.472s runner | Tool TAP output retained in conversation; exact process wall duration was not captured across yielded polling. Final wrapper-captured run follows. Added arrival-gap assertions afterward.; Additional continuous-ledger.json record |

The initial `scheduler-types-current` exit 2 records TS7006 in the concurrently developed continuous test acknowledgement callback. Its missing parameter annotation was corrected; the final repository type checks revalidate that source. The initial `privacy-lint` exit 1 was `prefer-const` in its new test fixture, corrected before the final lint pass. Neither failed command is presented as a successful check.

Root validation stages (final-validation-progress.json) and elapsed wall time:

| Stage | Status | Wall duration |
|---|---|---:|
| unit-lint-types | PASS | 94.524s |
| production-builds | PASS | 12.654s |
| private-browser-and-isolated-databases | FAIL | 525.198s |

Root validation stages (spec-validation-progress.json) and elapsed wall time:

| Stage | Status | Wall duration |
|---|---|---:|
| unit-lint-types | PASS | 106.030s |
| production-builds | PASS | 12.520s |
| chat:test:db | PASS | 108.296s |
| realtime:test:db | PASS | 38.268s |
| messaging:test:db | PASS | 174.540s |
| messaging:test:typing | PASS | 465.615s |
| chat:test:live | PASS | 63.465s |
| chat:test:occupancy | PASS | 47.689s |
| group-typing-1 | PASS | 117.452s |
| group-typing-2 | PASS | 97.240s |
| group-typing-3 | PASS | 112.406s |

The first `final-*` validation retained a failed stage: realtime database tests recorded 94/98 passes and private typing browser tests 17/19, with zero skips/cancellations. Private test M and two realtime assertions observed database-wide PostgreSQL notifications while those suites overlapped; parent subtest failures account for the remaining realtime count. Private test H separately timed out waiting for currently authorised typing wording. Its cause was not established and is not attributed to the notification overlap or claimed fixed by serialisation. All logs and nonzero exits remain recorded.

The final `spec-*` validation runs every database and browser suite sequentially, retaining the full assertions and no name filter. Unit, lint and five type checks run concurrently within their stage; the two builds run concurrently in theirs. Command wall durations include the declared validation contention and are not standalone performance measurements. All final stages use the final frozen corrective code/configuration hashes; earlier 011A or first-candidate results are not substituted.

The subsequent complete isolated private typing execution passed all 19 cases, including H and M, with natural exit 0 and no test/fixture change or name filter. The formerly failing realtime notification assertions also passed in the isolated 98/98 run. H's original timeout cause remains unproven; a later pass is not presented as a causal diagnosis.

Three consecutive complete group browser executions on the final source:

| Run | Passed | Failed | Skipped | Cancelled | Exit | Duration |
|---|---:|---:|---:|---:|---:|---|
| spec-group-typing-1 | 11 | 0 | 0 | 0 | 0 | 117.352s wall |
| spec-group-typing-2 | 11 | 0 | 0 | 0 | 0 | 97.141s wall |
| spec-group-typing-3 | 11 | 0 | 0 | 0 | 0 | 112.309s wall |

Captured healthy typing windows use three actual rendering browsers plus authenticated peer sockets at fixed 50-account membership; these are controlled 3/10/25/50 connected-account cohorts, not 1,000 browsers. Exact cohort instrumentation:

| Run | Connected accounts | Incoming | Accepted | Rejected | Outgoing | Coalesced | Normal occupancy / room authority queries | Elapsed ms |
|---|---:|---:|---:|---:|---:|---:|---|---:|
| spec-group-typing-1 | 3 | 12 | 12 | 0 | 12 | 11 | 1 / 0 | 9188.770 |
| spec-group-typing-1 | 10 | 52 | 41 | 11 | 40 | 37 | 0 / 0 | 9152.070 |
| spec-group-typing-1 | 25 | 112 | 101 | 11 | 125 | 96 | 0 / 0 | 9213.830 |
| spec-group-typing-1 | 50 | 562 | 550 | 12 | 550 | 589 | 1 / 50 | 30070.140 |
| spec-group-typing-2 | 3 | 12 | 12 | 0 | 12 | 8 | 0 / 0 | 9232.250 |
| spec-group-typing-2 | 10 | 52 | 41 | 11 | 40 | 37 | 0 / 0 | 9170.790 |
| spec-group-typing-2 | 25 | 112 | 101 | 11 | 100 | 97 | 0 / 0 | 9185.900 |
| spec-group-typing-2 | 50 | 212 | 201 | 11 | 250 | 246 | 1 / 0 | 9246.400 |
| spec-group-typing-3 | 3 | 12 | 12 | 0 | 12 | 11 | 1 / 0 | 9165.100 |
| spec-group-typing-3 | 10 | 52 | 41 | 11 | 40 | 37 | 0 / 0 | 9159.170 |
| spec-group-typing-3 | 25 | 112 | 101 | 11 | 100 | 122 | 1 / 0 | 9231.880 |
| spec-group-typing-3 | 50 | 462 | 451 | 11 | 450 | 492 | 1 / 0 | 24749.630 |

Across all 12 captured cohort windows, every following field is zero: `typingDatabaseOperations`, `persistentTypingWrites`, `observedRoomPostgresNotifications`, `unexpectedHistoryRequests`, `unexpectedParticipantRequests`, `additionalBrowserSockets`, `duplicateParticipants`, `draftDisclosure`, `hiddenDisclosure`, `remainingTypingSources`, `activeExpiryEntries`, `outstandingTimers`. Recorded zero-invariant result: **PASS**. Durable room/member/preference/message/audit fingerprints and private business state matched before/after each healthy window. Rapid valid starts deliberately exercise rejection; final stops still clear every source. Privacy changes, actual message delivery and block controls run separately from those zero-write windows. Each 50-account window crosses a normal fixed occupancy renewal; those existing authority queries are reported above rather than called typing-triggered lookup work.

| Run | Shutdown cycles | All cycles completed | Final sockets / transports | Final typing resource counts all zero |
|---|---:|---|---|---|
| spec-group-typing-1 | 2 | true | 0 / 0 | true |
| spec-group-typing-2 | 2 | true | 0 / 0 | true |
| spec-group-typing-3 | 2 | true | 0 / 0 | true |

Both shutdown cycles in each run release all sockets/transports, typing projections/indexes/timers/work, occupancy and room authority resources, database listener connection/retry/probe timers and dispatcher work. These are checked per cycle rather than inferred solely from the final manager snapshot. All three complete commands exit naturally with signal `null`; the runs are consecutive on the same final source.

Counts overlap focused suites and repeated executions. Benchmark scenario records are separate from Node test-runner counts. For lint/type/build/instrumentation commands, test counts are not applicable. Captured wall duration is distinguished from runner duration and uncaptured exploratory timings. The failed baseline, development and first validation executions remain in the retained development tables above; they are not counted as final passes.

### Resource cleanup and database impact

Guarded cleanup: **PASS**. Disposable database audit: tutorseekers_chat_test: 0 other clients, 0 fixture schemas, 0 temporary roles; tutorseekers_realtime_test: 0 other clients, 0 fixture schemas, 0 temporary roles; tutorseekers_messaging_test: 0 other clients, 0 fixture schemas, 0 temporary roles. Owned container absent: true; owned anonymous volume absent: true; 5 original containers and the cached image preserved. Database operations after removal: 0. The ephemeral local credential descriptor was removed after successful cleanup.

The typing manager has no SQL dependency. Its zero database-operation diagnostic is architectural, not a SQL proxy measurement. Controlled browser windows separately fingerprint durable room/message/member/preference/audit and private messaging state, observe actual PostgreSQL notifications and count history/participant requests and browser sockets. Deliberate consent/block changes and persisted messages are outside the healthy typing-only zero-write windows. No additional lookup, activity record, HTTP operation, socket or PostgreSQL typing notification is introduced.

### Deployment and limitations

Deploy the corrected realtime binary on the existing single replica. The version-1 web client and protocol remain compatible; no corrective database migration, grant, variable, dependency or infrastructure change is required. The complete feature still requires original migration 027 and its documented grants before first deployment. Preserve stored consent and generations on rollback. Restart discards ephemeral activity; recovery still requires genuine input.

The liveness result applies to sustained accepted positive starts/refreshes with stable eligibility. Real stops, expiry and policy/security/floor/cache changes must still invalidate obsolete populations. An endless adversarial sequence of hard invalidations can keep preventing any captured population from being safe to publish; starvation freedom under that different negative-mutation workload is not claimed. Temporary fail-closed admission while a new authority snapshot is indexed is reported separately from rate-limit suppression and viewer-frame usability. No eligible viewer is removed from the benchmark denominator merely to make its starved count zero.

### Corrective file inventory

Created:

- `benchmarks/chat-room-typing-continuous.ts`
- `docs/ts-chat-011b-handover.md`
- `tests/realtime-room-typing-continuous-privacy.test.ts`
- `tests/realtime-room-typing-continuous.test.ts`

Modified:

- `benchmarks/chat-room-typing.ts`
- `docs/chat-room-typing-benchmark.md`
- `docs/chat-rooms.md`
- `docs/realtime.md`
- `docs/ts-chat-011a-handover.md`
- `package.json`
- `realtime/src/messaging/room-manager.ts`
- `realtime/src/messaging/room-typing.ts`
- `tests/realtime-room-typing-authority.test.ts`
- `tests/realtime-room-typing-scheduling.test.ts`
- `tsconfig.performance.json`

### Publication and CI

The existing PR #6 receives a new normal commit after the stated baseline. The exact corrective commit, remote push result, terminal GitHub Actions run URL/status and clean working tree are verified after this document is frozen and recorded in the delivery report/PR. GitHub synthetic merge-preview testing does not mean a merge into main occurred.
