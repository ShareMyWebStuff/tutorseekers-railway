# TS-CHAT-012A — Unread visibility, reconciliation and divider corrections

## Delivery scope

This corrective ticket starts at reviewed commit `3245e0b123c6c479adc61efb73ca01b293d0055e` on `feature/ts-chat-012-unread-message-counts`, in existing [PR #7](https://github.com/ShareMyWebStuff/tutorseekers-railway/pull/7). That commit implements TS-CHAT-012; it does not resolve the three independent review findings. This handover records new corrective work separately from the earlier handover.

The ticket does not authorise a merge or production deployment. Main remains untouched. Generated logs, controlled baseline source, benchmark JSON and browser screenshots are retained under ignored `dist/ts-chat-012a`.

| Finding | Principal production changes | Permanent coverage |
| --- | --- | --- |
| R21 | `use-room-unread-progress.ts`, `room-unread-visibility.ts` | Visibility React suite, shared React fixture, native browser geometry |
| R22 | Migration 029; internal database event types/parser; realtime server/dispatcher/unread invalidator; room admission/occupancy/typing exact-member retirement | Deterministic matrix, realtime contracts/managers, PostgreSQL integration, native benchmark, browser membership workload |
| R23 | `workspace.tsx`, `message-history.tsx` | Divider React suite and full browser lifecycle/race assertions |

## CHAT-R21 — Read evidence from barely visible messages

### Root cause and baseline reproduction

The old detector compared the visible message height with 60% of the smaller of the message and already-clipped history heights. A conversation almost outside the browser therefore reduced the threshold to a fraction of a pixel. Any positive horizontal overlap also qualified.

The permanent `one visible vertical pixel never automatically reads a message` regression was executed against unchanged production source at the reviewed baseline. Its focused React fixture has a 200px history, a 100px peer message, a focused visible document and history top at `window.innerHeight - 1`. After 650ms, beyond the existing 500ms coalescer, it recorded **one automatic POST instead of zero**. The baseline failure is retained in `baseline-one-pixel-red.log`.

### Correction

`room-unread-visibility.ts` computes the actual usable client rectangle, excluding borders and scrollbars and preserving scale. It intersects that rectangle with the browser/visual viewport and clipping ancestors, and rejects hidden, inert, transparent, zero-size or nonrectangular-clipped presentations. A normal message must expose at least **60% of its own rendered height and 60% of its own rendered width**. The denominator cannot shrink to a clipped sliver.

Oversized messages use a conservative reading-through policy: both available viewport dimensions must be at least 96px; at least 60% of that meaningful conversation viewport and 60% of the message width must be exposed. Each qualifying sample must join one contiguous observed prefix, starting at the message top and eventually reaching its bottom. The first strip alone cannot mark the long message read. Each message retains only its height and furthest contiguous observed offset. Panels smaller than this minimum retain explicit Mark all as read and unread navigation.

The hook coalesces measurement into one animation frame. Native intersection, captured document/ancestor scroll, element/ancestor resize, viewport changes, focus/visibility and relevant style mutations trigger reassessment. Presentation changes retire incomplete long-message coverage. Authority, room/controller identity, access loss, hard resets and unmount retire protected observations and pending work. Existing server-authorised contiguous-prefix checks and one active read operation remain unchanged.

### Permanent coverage and native evidence

`tests/chat-unread-visibility.test.ts` covers tiny vertical/horizontal strips, 10%/59%/exactly60%/greater coverage, clipping, hidden/inert/transparent styles, document/workspace focus, outer/nested scrolling, resizing, oversized desktop/mobile progression, earlier unseen gaps, pending navigation/authority loss and observer cleanup. Negative cases wait beyond the coalescer and assert zero POSTs.

`tests/browser/chat-unread-geometry-corrections.ts` creates real authenticated PostgreSQL lessons and arranges actual adverse DOM geometry. It checks both request counts and persisted membership cursors for negative cases, exact-threshold advancement, outer document scrolling and mobile oversized reading. Browser geometry, focus and the product detector are not mocked.

Final counts and native measurements are recorded in the validation section below.

Native geometry uses a 1440×1000 desktop viewport, 200px conversation and normal articles 280px wide by 100px high. Each negative waits 650ms and confirms **zero POSTs, PostgreSQL cursor `0→0`, unread count `3→3`**. Actual geometry is asserted, rather than inferred from a requested CSS position:

| Presentation | Actual exposed pixels | Result |
| --- | --- | --- |
| One vertical pixel | 1/100 high | No read |
| One horizontal pixel | 1/280 wide | No read |
| 10% / 59% height | 10/100 / 59/100 | No read |
| Insufficient width | 165/280 wide | No read |
| Nested clipping ancestor | 1/100 high within the parent clip | No read |
| Transparent / inert ancestor | Geometric rectangle present, presentation concealed | No read |
| Exactly 60% height, full width | 60/100 high | Cursor `1`, count `2` |
| Outer document scroll reveals next peer | Meaningful normal presentation | Cursor `2`, count `1` |
| 390×844 viewport, 1,000px long message | First 200px strip alone, then contiguous scroll-through | Initially no POST; final cursor `3`, count `0` |

## CHAT-R22 — Repeated access signals starve reconciliation

### Root cause and two distinct reproductions

Migration 025 emitted the same room-only access signal for every membership change. The service consequently sent account-wide hard resets to all connected room members, although another member joining/leaving does not change an existing viewer's read authority or count. Correct client generation fences repeatedly concealed state and canceled unfinished summaries.

The original raw production-controller reproduction and the genuine PostgreSQL chain were captured before production fixes. With 150ms responses, 100ms input and ten seconds of activity, each produced **34 started requests, one initial completion, 33 cancellations and zero successful updates during input**. The real chain contained 100 membership transitions and 100 eligible messages. Logs are `reconciliation-raw-baseline.log` and `reconciliation-membership-baseline.log`.

A true hard reset remains a security withdrawal. Repeated genuine authority invalidations faster than safe reauthorisation must keep the state concealed. The permanent raw-reset test checks that property and stable recovery; it does not relabel insecure acceptance of fenced responses as scheduler progress. Production liveness is qualified with precisely classified membership events and legitimate required count changes.

### Correction and security boundaries

Additive migration **029_chat_room_member_unread_invalidation.sql** gives the internal membership event its trusted affected account, using the immutable membership identity. It changes only notification function behavior, adding no table, cursor, index, backfill or data rewrite. The earlier migration is not edited. Relevant membership role/status/generation/restriction/history/admission changes still notify; cursor-only writes do not. Missing/retired identities preserve the conservative legacy room fence. An oversized UTF-8 subject also falls back to the bounded room-only fence instead of silently losing a security notification; a real 512-character four-byte subject regression covers this case.

The strict internal `chat.room.membership_changed {roomId,userId}` contract is never forwarded to browsers. At receipt, before bounded dispatcher admission, the affected account's unread state and room admission/typing/occupancy proof are fenced. Unchanged viewers retain safe work and receive no membership-activity unread hint. That avoids both starvation and disclosure of otherwise hidden member activity. Ordinary messages and own-device reads continue to request one bounded follow-up behind running work.

Room-wide configuration, owner/account eligibility, blocking, session withdrawal, transport/listener recovery and unknown legacy room changes retain their conservative security paths. Generation checks are preserved. Exact member invalidation cannot release a previously captured admission. Occupancy/typing retirement also distinguishes subjects absent from all live/cached/running proof, so unrelated membership churn cannot repeatedly invalidate another viewer's renewal.

### Bounds and permanent validation

The existing summary controller still owns one active request, one fixed 200ms timer and one dirty follow-up bit. The room controller retains one physical operation and its 250ms refresh/500ms observation coalescers. No additional database operation per ordinary typing transition, additional socket, browser polling or per-recipient message storage is introduced. Ordinary read writes retain their existing authoritative transaction. The invalidator's 512-key cap, 1,000-user slices and yielding remain in force.

`tests/chat-unread-reconciliation.test.ts` runs all 25 combinations of 25/50/100/250/500ms input and 25/100/150/300/500ms responses, each for ten simulated seconds, across two tabs and three rooms. It measures required updates during input, single-flight ownership, bounded pending work, final convergence, genuine withdrawal and listener recovery. The original 150/100 case has a 1,000ms delivery bound; slower combinations use the explicit `400 + 2 × responseMs` bound.

`tests/realtime-room-membership-invalidation.test.ts` covers strict event parsing, minimal browser hints, immediate exact-subject fencing, pending admissions, unrelated viewers and bounded typed scheduler state. `tests/integration/chat-unread-reconciliation.test.ts` and `benchmarks/chat-room-unread-reconciliation.ts` use real committed PostgreSQL membership/message events, production routing/controllers and native timers for at least 30 seconds. They include multiple rooms/sessions, own withdrawal under continued input, replacement admission, listener recovery, a final in-flight invalidation and resource teardown.

Final native metrics are recorded below. Post-input settling is reported separately and cannot count as during-input delivery.

## CHAT-R23 — Obsolete New messages divider

The old workspace preferred the first unread ID captured on entry whenever that message remained loaded. A later authoritative zero count therefore disabled Mark all as read but left the historical divider visible.

An additional isolated replay runs the permanent first regression with the expanded test-only fixture against archived **unchanged 3245e0b production source**. It again fails with one divider versus zero (`divider-archived-baseline-red.log`, natural exit 1). The earlier chronological RED and the later replay are distinguished; the archive received only test fixture/regression files after the baseline SQL benchmark finished.

The permanent five-unread mark-all regression was run before product changes: after the successful response reported count `0` and null first-unread fields, the actual DOM still contained one divider instead of zero. The corrected workspace keeps entry/navigation positioning separate from the displayed boundary. Only the latest nonzero authoritative first-unread ID, loaded as a canonical peer message, can render the divider. Zero removes it; an outside-window boundary retains Go to unread without fabricating a divider. Message history also defensively excludes own messages.

Bounded viewport anchoring preserves the current article when only the divider changes, without triggering history reload or navigation positioning. A DOM-free React commit boundary captures the visible article immediately before divider mutation and compensates only that commit's movement. Coordinates are relative to history, so outer document scrolling, earlier resizing and message reflow cannot be mistaken for divider movement. A corrective development regression first reproduced an unwanted scroll from 250px to 310px after a 60px reflow; the commit snapshot fixes it without extra observers or per-frame work.

`tests/chat-unread-divider.test.ts` asserts actual separator/message identifiers and accessible labels for mark-all, partial/final reads, snapshot five plus concurrent sixth, remote-device/tab cursors, blocked authors, window changes, navigation, reconnect, failed writes/refreshes, serialised stale work and new incoming messages. The browser suite independently repeats the important lifecycle/race cases with real HTTP/PostgreSQL state and badges.

## Validation and measurements

### Three consecutive complete unread browser executions

All three `npm run chat:test:unread` executions below ran sequentially after the final product and browser-harness changes. Each passed **20/20 Node records**, zero failures/skips/cancellations, natural exit 0. Records include the parent test. Each run includes the original scenarios plus the corrective geometry, divider and ten-second real membership workload; no scenario was filtered or retried inside a run.

| Evidence label | Seconds | Normal connected update | Maximum recovery | During-input required contributions covered | First fresh membership update | Maximum required delay | Separate final settling |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `unread-1-final-v5` | 105.801 | 216.681ms | 302.617ms | 95/100 | 542.370ms | 640.412ms | 467.528ms |
| `unread-2-final-v5` | 107.854 | 200.753ms | 310.714ms | 95/100 | 537.648ms | 684.899ms | 608.266ms |
| `unread-3-final-v5` | 107.299 | 242.799ms | 311.245ms | 95/100 | 553.906ms | 617.906ms | 526.932ms |

Each membership window maintains 100 real leave/rejoin operations and 100 persisted messages over 10.007–10.014 seconds, with real summary responses held for 150ms. It produces 24 legitimate successful updates during input, **zero starved eligible viewers**, zero unavailable count samples and no lost final contribution. Required contributions covered by a later authoritative snapshot are counted independently of frame count; coalescing does not manufacture one duplicate frame per input. All 100 contributions are covered after the separately reported bounded settling phase.

The 100ms cadence is a target, not an assumed observation. Actual interval p95 is 117.501/113.906/115.433ms and maximum is 185.168/115.720/121.758ms. Run 1's isolated 185ms input outlier is retained; a later 55ms interval catches up. Every run asserts p95 input faster than the 150ms held response and proves progress during continuing input. No quiet period qualifies delivery.

All connected updates meet the 1s target and all nine authenticated recovery observations meet 2s. The runs verify real PostgreSQL cursor persistence, foreground/hidden-tab privacy, bilateral blocking, earlier unread gaps, large backlog navigation, multiple tabs/devices, concurrent snapshot reads, drafts, existing message delivery, private messaging independence and account switching. Divider checks assert actual message identifiers and accessible labels. Mark-all zero removes the divider without a document reload; a snapshot of five preserves an independently arriving sixth; a remote context clears both devices.

Maximum global request overlap and physical authenticated connection count per page are one. Every run verifies complete realtime shutdown: pool total/idle/waiting zero, sockets/transports zero, stopped listener/dispatcher, empty room/occupancy/typing indexes and no unread timer/request/recovery/pending key. The final three explicit realtime shutdowns complete in 3.72–4.93ms. Fixture teardown and final catalog/port checks are recorded separately below.

`qualifying-browser-source.json` retains 466 broad SHA-256 fingerprints, covering product sources, migrations and browser fixtures/harnesses; final delivery compares the same set again. A later fix is confined to the separate `chat-membership-browser.test.ts` entrypoint, which is not imported by the unread suite. The audit records that explicit exception and requires every product, migration and unread dependency to match. Both broad fingerprints are retained. Logs, acceptance JSON and screenshots are in each label's ignored directory.

### Native and focused corrective validation

The final focused React execution passes **71/71**: 45 visibility, original seven UI and 19 divider records, natural exit 0 in 69.97s. The final focused scheduler/contract execution passes **129/129**, natural exit 0 in 6.355s. Its production-controller matrix covers all 25 ten-second input/response combinations, including primary 150/100 delivery with a 500ms maximum required delay. The separate oversized UTF-8 PostgreSQL fallback regression passes 1/1. These focused records overlap the broad command suites and are not added as unique tests to their totals.

The occupancy-enabled isolated native workload (`reconciliation-native-final.json`) runs for **30,012.568ms**, with 300 committed other-member changes and 300 eligible messages across three rooms and two independent authenticated sessions. It covers **594/600 required tab contributions during input**, all 600 after separate **185.471ms settling**, and **zero starved tabs**. First deliveries are 459.522/459.706ms; median/p95/p99/maximum required delay is **365.605/535.352/561.603/831.030ms**. The active conversation makes 196 updates during input. Three real shared occupancy lookups complete and both visible viewers renew authority during the workload. Its empty typing-projection control records seven completed and zero abandoned passes; active typing fairness is separately covered by the retained R19/R20 regressions and typing browser cohorts.

Native request totals, including setup/recovery/security tails, are 388 started, 385 completed, three cancelled and zero outstanding. The three own reset frames are legitimate listener recovery, own withdrawal and renewed admission; other-member changes produce zero such hints and zero unchanged-viewer access frames. Maximum physical concurrency and pending follow-up per controller are one. Genuine withdrawal under continuing input conceals the old room, a new admission recovers only current history, and the final in-flight invalidation converges. Maximum consecutive global unavailability is 380.185ms during legitimate recovery, not an indefinitely unavailable ordinary refresh.

Native event-loop delay p95/maximum is 21.086/25.772ms. Controller-process CPU user/system is 2,860,000/500,000 microseconds; RSS is 125,157,376 bytes. These figures exclude PostgreSQL's separate process and include the controlled recorder, rather than claiming pure product CPU. Requests/timers/interests, invalidator state, room-manager work, occupancy/typing indexes/graces and owned schemas/pools are all zero after cleanup.

The full `chat:test:db` execution independently repeats the workload for **30,007.162ms** and passes. It records 300 accepted membership commits, **9.9976/s**, with 299 measured intervals: minimum/median/p95/maximum **55.879/99.174/110.585/125.843ms**. Thus even the longest observed interval remains below the held 150ms response. It covers **596/600** required tab contributions during input and all 600 after **262.934ms** settling, with zero starved tabs. Required delivery median/p95/p99/maximum is **367.644/547.579/676.886/859.394ms**; both occupancy viewers renew, active-room updates total 196 and cleanup again reports zero resources. This repeat uses the metrics-only committed-cadence instrumentation and is retained as `reconciliation-from-full-db.json`.

### Complete command results

All **21 named required command families** and **seven applicable additional families** pass. The additional families are realtime build, performance typecheck, private messaging database tests and four private/transport browser suites, because shared realtime routing changed. The six unit/database suites contain **2,988 passing records**. Fourteen final successful browser executions contain **247 records**, including the three repeated unread executions: **3,235 executed passing records** in total. These are Node records including parents/nested cases and repeated coverage, rather than a unique-test count. Final executions have zero failures/skips/cancellations and natural exit 0.

| Command | Final result | Seconds |
| --- | --- | ---: |
| `npm run lint` | PASS | 28.495 |
| `npm run chat:typecheck` | PASS | 11.915 |
| `npm run chat:check:locale` | PASS | 0.759 |
| `npm run chat:test` | 949/949 | 68.967 |
| `npm run chat:test:db` | 391/391 | 178.621 |
| `npm run realtime:typecheck` | PASS | 8.337 |
| `npm run realtime:client:typecheck` | PASS | 8.405 |
| `npm run realtime:test` | 733/733 | 55.282 |
| `npm run realtime:test:db` | 98/98 | 41.793 |
| `npm run messaging:typecheck` | PASS | 10.235 |
| `npm run messaging:test` | 548/548 | 20.653 |
| `npm run chat:test:directory` | 23/23 | 119.240 |
| `npm run chat:test:membership` | 12/12 | 48.052 |
| `npm run chat:test:messages` | 9/9 | 32.770 |
| `npm run chat:test:live` | 12/12 | 68.890 |
| `npm run chat:test:reliability` | 1/1 | 146.468 |
| `npm run chat:test:occupancy` | 8/8 | 50.103 |
| `npm run chat:test:typing` | 12/12 | 111.028 |
| `npm run chat:test:unread` | 20/20 | 107.299 |
| `npm run chat:benchmark:unread` | PASS | 379.430 |
| `npm run build` | PASS | 22.511 |
| `npm run realtime:build` | PASS | 3.388 |
| `npm run perf:typecheck` | PASS | 6.273 |
| `npm run messaging:test:db` | 269/269 | 196.985 |
| `npm run messaging:test:browser` | 20/20 | 84.240 |
| `npm run messaging:test:typing` | 19/19 | 482.071 |
| `npm run messaging:test:live` | 54/54 | 487.695 |
| `npm run realtime:test:browser` | 17/17 | 54.953 |

The ledger retains earlier development failures; the final audit selects the latest successful result for each family and independently validates the last three complete unread executions, sample counts, target results and source fingerprints. Typing browser cohorts remain 3/10/25/50 participants. The private live suite retains its 330-conversation bounded-window checks and separate 20-draft controls. No full suite is silently skipped or retried until green.

### Same-hardware SQL benchmark comparison

Final complete reports: `dist/ts-chat-012a/unread-baseline-3245e0b.json` and `unread-corrected-sql.json`. Both passed on the same hardware, runtime, PostgreSQL and settings, with normal triggers, identical fictional fixture totals and sequential isolated execution. `benchmark-provenance.json` shows the benchmark, count SQL, repository, summary controller and canonical access helper identical after only CRLF-to-LF normalization; raw hashes differ. This single pair cannot causally attribute SQL improvement or regression to the routing correction. Migration029 refines membership-DML notification routing; it does not execute on the measured read-only summary path.

Primary p95: 175.583 to **178.480ms** (+2.897ms, +1.65%), passing the 200ms target. Half-blocked p95: 176.798 to **172.436ms**, also passing 200ms. Own-read p95: 26.599 to **25.852ms**, passing 100ms. All have 100 measured samples following five warm-ups. The 50-room 100/1,000-depth cells, deep room and zero-unread scenarios also have 100 samples; other room-grid/cardinality cells have 20 following five warm-ups; concurrency has 25 cycles. No specified p95 target missed, and all correctness/cleanup assertions passed.

Material observed regressions/outliers must remain in handover:

- At 100 joined rooms with 1,000-message primary rooms (50 deep plus 50 small; 20 samples), median increased from 29.586 to 36.230ms, p95 from 35.939 to **55.594ms** (+54.69%), and maximum from 41.325 to **250.485ms**. Individual captured statement round-trip maximum increased from 28.206 to 144.367ms. Cause remains unresolved: the report lacks per-sample PostgreSQL CPU/wait and host scheduler attribution. Preserve this observed distribution/tail regression.
- Primary corrected maximum was **205.073ms** and blocked maximum **215.365ms**, despite passing p95. Separately instrumented primary EXPLAIN took 203.560ms before and 208.630ms after; blocked took 192.984 and 189.153ms. Main count SQL hash is unchanged.
- Concurrent 25-cycle p95 increased from 49.435 to 56.482ms (+14.25%), while median and maximum improved; maximum fell from 70.910 to 60.697ms.
- Event-loop maximum increased from 42.893 to **53.150ms**, with p95 16.105 to 16.114ms. The aggregate monitor has no outlier timestamp or cause attribution. This process-wide monitor and the 250ms repository-request tail are distinct from a synchronous scheduler batch.
- Every relative p95 change and both medians are explicit for all 18 summary cells, six cardinalities, reads and concurrency in `docs/chat-room-unread-benchmark.md`. Historical TS-CHAT-012 v1/v2 evidence and prior failures remain.

The unchanged native 100-message stage covered 83 deliveries during input and 17 during settling before, versus 92 and eight after. Corrected input duration was 2,521.926ms. Delivery median/p95/p99/maximum were 332.148/491.062/506.325/511.475ms; final required update delay was 342.293ms. Both runs used 11 requests, maximum one active request/follow-up/timer, 105 notifications and one request for 1,000 reconnect signals. Five offline messages recovered after 363.503ms, versus 367.795ms before. Both recorded zero incorrect counts and zero lost final updates.

Whole benchmark elapsed time increased from 372.116 to 378.655 seconds. Sampled Node RSS increased from 133,804,032 to 135,368,704 bytes, and final heap from 16,247,360 to 18,100,744 bytes. Node CPU user/system changed from 3,891,000/797,000 to 3,688,000/953,000 microseconds, excluding PostgreSQL CPU. Both independently verified zero owned schemas and named pool connections; controller timer/deadline/request/interests/dirty/running resources were zero. Final counts matched: 1,006 accounts, 106 rooms, 2,296 memberships and 595,730 messages, with no recipient message rows. Summary statement counts remain 11 per request: 275 for 20 measured samples plus five warm-ups, or 1,155 for 100 plus five.

### Development failures retained

The exact original baseline failures and the additional reflow RED are retained separately from GREEN qualification. Early static checks exposed a fictional role spelling and two browser emit typings; those were corrected before final static validation. Four development full-browser attempts stopped before complete qualification: one selected a duplicate room-card locator, two geometry attempts caught a pagination control placing the intended one-pixel message entirely below the viewport, and one reached the new membership workload but correctly rejected rejoin without its required generation. The tests now check every duplicate card, assert actual pixel exposure, isolate geometry from pagination decoration, and use the canonical current generation. No product assertion, authorisation check, rate limiter or production deadline was weakened. All four failed logs remain; none counts toward the three final executions.

An initial native seed also failed PostgreSQL `user_role_check` because the fixture used `parent` instead of the existing `parent_guardian` enum. Its provisional `reconciliation-native-after.log` was reused by the rerun and no failure JSON was written; the raw failed native log is therefore unavailable. The contemporary tool transcript and retained initial typecheck report record the error. Later isolated/final native artifacts have separate names and are the evidence used here.

One early focused manager run recorded 103/104: a newly added captured-candidate test required zero watcher frames, although a legitimate follow-up emitted an empty, authorised projection. The fixture assertion was corrected to require **zero participants in every emitted frame**, retaining the subsequent zero-count and empty-participant checks. It still fails if any retired participant is restored. No production fence changed for this fixture correction; the later expanded run passes 129/129. The original failure is retained in `reconciliation-final-focused.log`.

The existing membership browser suite subsequently recorded nine passes and two failed records (one failed scenario plus parent). Its observed session 429 retry restored a consumed `#room-left` fragment through same-document navigation, so no fresh session request could recover the temporary error. The membership-only helper now reloads that selected read when Playwright returns `null`; successful writes are never replayed. Its focused transport regression is RED then GREEN and asserts one successful operation, one document reload and the original authenticated heading/notice readiness. The complete suite then passes **12/12**, natural exit 0 in **48.052s**, preserving all ten original functional scenarios. No product code, shared browser fixture or unread dependency changes. Failure, focused evidence and successful full log are retained separately.

### Independent resource cleanup and delivery

After all database/browser commands, catalog checks at 2026-12-19T13:02:49.950Z find **zero owned fixture schemas, zero other client-backend connections and zero restricted test roles** in each of the three disposable databases. Extension namespaces are identified through PostgreSQL extension ownership/dependencies, not mistaken for test schemas. Both reserved loopback ports **64911 and 64912** were independently rebound and released. This complements the direct service diagnostics and natural command exits.

The exact task-owned container `9c8fcd03ba169a6635b9875bcbc3e45009d44c80bd8ac3b2142a606c693dce8f` was verified against its name and `codex.ticket=ts-chat-012a` label, then removed with its anonymous volumes. Its temporary credential JSON was removed. The four pre-existing containers retain IDs `3e3b9c6fb5f6`, `2695d55a1043`, `b285b78cc62f`, `ca63ecb97d3b` and remain running. The normal development database, environment file and unrelated services were not reset or stopped. Sanitised proof is retained in `cleanup-database-ports.json` and `cleanup-containers.json`.

Generated logs, query plans, screenshots, baseline source and audit files stay ignored under `dist/ts-chat-012a` and are excluded from the commit. Source review covers the correction against 3245e0b and the complete feature PR against main. Delivery uses the existing branch and PR #7, a normal new commit/push, and verification of the exact remote/PR head and GitHub Actions. The publication SHA and exact-head CI result are recorded with the PR and final delivery report. No merge, branch deletion, history rewrite or production deployment is part of this ticket.

## Operational compatibility and limits

Migration 029 is necessary because the previous internal envelope omitted the affected member; no client can safely infer that missing authority fact. Upgrade all realtime listeners to the compatible parser **before** enabling migration 029's new event emission, then update web. Updated realtime accepts both the old conservative room event and the new exact membership event. An older realtime binary cannot parse the new event and must not be rolled back against the new emission without an explicitly reviewed restoration of legacy notification behavior. Retain committed read cursors and all existing schema data. This ticket executes no production migration or deployment.

Current repository/transport replica limitations remain. Geometry is conservative rectangular visibility evidence, not proof of human attention; explicit read controls remain available. Native/database/browser qualifications use fictional local accounts and disposable loopback PostgreSQL/PostGIS databases. Performance figures describe their measured workload and hardware, not production capacity.

The ignored local `.next` artifact is built for test realtime origin `http://127.0.0.1:64912`. Rebuild with the intended existing `NEXT_PUBLIC_REALTIME_URL` before using that artifact for normal local operation or deployment. The normal `.env` and development database are unchanged.
