# TS-CHAT-013 handover

## Scope and source control

Implemented group chat in-app notifications and independent persistent account/room preferences on `feature/ts-chat-013-group-notifications`, starting at verified merged `origin/main` commit **1038e08c1cd2be83e7a4cc76a9d0f0a8b608920f**. Existing private push/email, messages, unread cursors, occupancy and typing remain separate. No production deployment, history rewrite or main-branch change is part of this ticket.

The [architecture and operator guide](chat-room-notifications.md) describes the contracts, full precedence, lifecycle, defaults and staged deployment. Final commit/remote/PR/Actions verification is recorded in the delivery report and ignored `dist/ts-chat-013/delivery-proof.json`; a commit cannot embed its own SHA.

## Implementation

Migration **030_chat_room_notification_preferences.sql** creates lazy global and admission-scoped room preferences, optimistic revisions, authoritative UTC expiries, validation/ownership guards and retirement cleanup. Defaults are enabled, silent, generic and inherit. Supported mutes are one/eight/24 hours, seven days and indefinite; unmute restores inherit. Global disabled always wins. Database time decides mute eligibility; browser clocks only format expiry. Genuine new admissions reset preferences; continuous admissions preserve them. Old contexts cannot write a replacement admission. Account deletion removes private preferences while retaining historical identity, membership and messages.

Authenticated strict own-account HTTP operations provide global, single-room and bounded batch reads/writes with existing origin/CSRF, session, safeguarding, durable rate limits, private cache controls and safe structured errors. Account settings preserve unsaved choices after temporary failures, conflicts and failed sign-out. Joined cards show mute state and the workspace has accessible room controls.

The existing listener/Socket.IO connection carries a separate minimal versioned new-message contract. Unread invalidations remain content-free and are neither new-message nor notification-authority signals. The publisher captures message IDs before dispatcher coalescing, batches one current set-based query per 32 messages/1000 connected accounts, filters exact valid sessions, admission/history boundaries, canonical room visibility, bilateral author blocks, own messages and current preferences. It never persists per-recipient messages or caches an allow decision.

Browser presentation uses a separate stable context and viewport below site navigation in document flow, preventing alerts overlaying room navigation or the composer. Only that viewport rerenders for aggregate changes. Maximum three visible cards, fixed six-second aggregation/dismissal, ten-second per-room pacing, bounded pending/dedupe state and generic overflow prevent flooding. Keyboard/pointer pause cannot outlive the verified room/session authority limit. Active authorised same-room readers suppress both latest/older-history alerts without advancing any cursor; existing older-history new-message controls remain intact. Hidden/unfocused tabs discard optional alerts and durable unread restores missed state.

Web Locks and BroadcastChannel select one eligible focused visible owner within a browser account. Both are required; unsupported browsers safely retain unread/message functionality without supplementary alerts/sounds. Only opaque dedupe IDs and bounded remaining sound cooldowns cross the account-scoped channel. Independent profiles/devices may notify independently; preferences are current across devices. Original Web Audio tones require real user interaction and permitted autoplay, default off, maximum once per ten seconds per coordinated account. Elapsed time is monotonic. The server-clock upper bound includes the full measured response roundtrip so a late response or wrong browser wall clock cannot extend presentation authority.

## Security and progress review

Permanent regressions and genuine pre-fix evidence cover these implementation findings:

- Queued messages could replay after re-enable/unmute or automatic mute expiry. Revision-positive preference timestamps and the expired mute boundary now exclude messages from the earlier opt-out period. Lazy unchanged defaults do not discard new work.
- Known withdrawal during a queued/running pass must outlive a quick restoration. Account/session/room/membership serial fences retire only affected older work; unrelated viewers keep making progress.
- Unrelated account/session/room activity must not reset other users or disclose activity timing. Bounded viewer/owner/room indexes scope resets to known affected audiences. A permanent 1000-viewer churn test requires zero unrelated resets/abandoned passes and first/middle/final progress.
- A delayed handshake previously used authentication-start time as its notification baseline. A per-socket WeakMap now records ready activation; old messages cannot become reconnect alerts.
- Publication checks both ingress and authority expiry after yields. Capacity eviction clears private presentation before forgetting its withdrawal dependency. Cleanup removes all indexes and timers.
- Ordinary presentation updates previously cancelled/replaced the same timer, risking starvation under timer clamping. An existing earlier/equal wakeup is preserved; 3000 arrivals at three-millisecond intervals prove dismissal during continuing input.
- Membership unread resets previously disabled cached client eligibility during preference refresh, dropping a healthy immediately incoming notification. Server-authorised wire decisions now own eligibility; the independent notification reset clears cards/fences stale responses while retaining the safe clock baseline.
- An authorised alert before user interaction consumed both presentation/tab sound allowances without playing. An inconclusive native probe prompted a provider-level RED regression that independently proved the budget bug. The initial probe itself had a free imported performance binding/helper in its browser-serialized callback, so its zero counter was invalid playback evidence; this was corrected with self-contained browser globals and positive original-method instrumentation. Positive provider graph tests now require playback after unlock; failed/suspended attempts do not consume the presentation allowance, and partial graph failures stop/disconnect allocated nodes safely. The first three browser passes were marked provisional and excluded from final qualification; three fresh executions passed after the corrected build, as recorded below.
- A message could arrive after focus moved but before the Web Lock transferred. A supported eligible foreground tab now buffers at most 32 events for a fixed one-second handover and drains through the same current eligibility/dedupe checks. Background, expiry, reset, logout and disposal cancel it; overflow withdraws uncertain counts. Pure regressions and an immediate native focus/send scenario cover this gap. Sound claims also check current eligibility before a delayed blur listener updates cached ownership.
- Initial fixed mobile placement covered the workspace Back link/title. Actual screenshot review led to the dedicated normal-flow viewport; three-card browser geometry checks include header, Back link, room heading and composer, with focus and reduced motion assertions.

Authority is checked at the fresh SELECT and subsequent confirmed PostgreSQL signals fence publication. No distributed atomicity with an unobserved later commit or exactly-once transport is promised. Ready-baseline/ten-second freshness conservatively omit optional alerts from very long transactions; durable unread remains authoritative. No historical, reconnect, initial unread, read-cursor, preference, membership-only, typing, occupancy or sender-own notification is generated.

## Bounds and recovery

Server bounds: 512 pending IDs, 4096 dedupe IDs, 4096 user-room authority records with three reverse indexes, 512 combined pending security markers plus at most 512 captured-pass fence entries, 32 IDs/query, 1000 accounts/query slice. Authority records expire within 30 seconds using one sweep timer; dedupe has one expiry timer. Security markers exist only while relevant queued/running work exists. Yielded publication chunks target eight milliseconds/50 recipients. Ordinary messages coalesce behind finite running work rather than restart it.

Client bounds: three visible cards, 32 pending records, 1024 recent IDs and 128 room watermarks/pacing records. Counts are observed eligible events, never unread totals; uncertain counts after capacity eviction/overflow use generic wording. One presentation timer preserves the earliest required deadline; one separate bounded handover timer expires foreground ownership work. Disconnect, logout, account switch, authority loss and shutdown clear the applicable presentation and stale responses. Overload/listener recovery intentionally prefers durable unread to replayed optional toast history.

## Coverage and evidence

The complete 65-case mapping is retained in ignored `dist/ts-chat-013/coverage-audit.md`. Permanent clusters are:

| Requested cases | Main sources |
| --- | --- |
| 1-18 preferences, persistence, concurrency, failure recovery | `chat-notification-preferences-api`, `chat-notification-client-api`, React and PostgreSQL preference tests; browser A/B/D/E/J2 |
| 19-31 current eligibility, blocks, safeguarding, sessions, account switching | PostgreSQL eligibility matrix; realtime queued/running fence tests; React account switch; browser A/H/I |
| 32-50 suppression, order, duplicates, tabs, bursts, navigation and accessibility | presentation/tabs/clock/React tests; native browser C/C2/F/G/J; sustained production-controller benchmark |
| 51-58 initial/reconnect/restart, durable unread, private independence | PostgreSQL replay baseline tests; browser A/D/E/K/L; affected private regressions |
| 59-63 existing occupancy, typing, R19-R23 | full affected realtime/chat suites and required occupancy/typing/unread browser commands |
| 64-65 queued cancellation and cleanup | realtime fence/stop tests, React stale response tests, native browser H/L and benchmark shutdown diagnostics |

## Three final browser executions

These are complete consecutive post-fix executions of `npm run chat:test:notifications`, after the final product changes. Earlier failed development runs and the three superseded passes are excluded. Each execution reports 15 functional scenarios plus its aggregate parent (16 Node records), natural exit 0, zero skips/cancellations, zero observed unauthorised/duplicate/error assertions and zero retained group resources.

| Execution | Passing records | Seconds | First alert ms | Immediate focus/handoff ms | Native oscillator starts |
| --- | --- | --- | --- | --- | --- |
| 1 | 16/16 | 41.360 | 120.896 | 144.601 | 1 |
| 2 | 16/16 | 42.208 | 123.679 | 339.273 | 1 |
| 3 | 16/16 | 41.631 | 112.475 | 119.405 | 1 |

All four source proofs (before/after the qualification chain) match **492 files, SHA-256 `5750cbe29a33342a834420856a7b406441815be873e785520af12c6b246d0092`**, build `j6nmQPr-xY0TEJOQ9c2gU`. Native original Web Audio methods scheduled exactly one opted-in tone per execution across the two-tab interval test, with running contexts and zero graph errors; physical speaker output quality was not measured. Each document retained one physical authenticated Socket.IO connection. Mobile three-card painted geometry excludes the global header, room Back link/title and composer; keyboard focus and reduced motion are preserved. Dismissal preserves the exact saved cursor and unread count.

Evidence: `dist/ts-chat-013/notifications-final-browser-audit.json`, the three `notifications-positive-qualifying-*` execution logs/reports, source manifests and screenshots.

A later Node-only React test fixture correction samples event time once instead of three independent `Date.now()` calls (which could yield invalid 6001/30002ms bounds under load). It strengthens every synthetic event with the strict production validator and adds an advancing-clock regression; the full chat unit suite then passed 1017/1017. This isolated unit file was explicitly outside the declared 492-entry native manifest. All 492 entries and nine benchmark dependencies remain identical after the correction. An independent AST walk found no native/runtime/benchmark import path to the unit file; no archived pre-fix unit hash is claimed. See `finalsourceaudit-post-unit-fixture.json` and `react-wire-timestamps-proof.json`.

## Final notification performance evidence

The final complete `npm run chat:benchmark:notifications` run passed with natural exit 0 in **48.870 seconds**. Evidence is `dist/ts-chat-013/notifications-benchmark-final-2/report.json`; the nine measured dependency hashes match current source in `finalsourceaudit.json`.

This uses real PostgreSQL 17.12 with normal triggers (`session_replication_role=origin`), its actual LISTEN events, the production set-based eligibility store, publisher and presentation controller. Clients are **simulated**, not 1000 rendering browsers. Native multi-tab, DOM, audio and mobile behaviour is qualified separately by the three complete browser executions.

Hardware/runtime: Intel(R) Xeon(R) W-2135 CPU @ 3.70GHz, 12 logical CPUs, 63.68 GiB host memory; win32, Node v24.10.0; PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit. Only nonce-owned disposable fixture data was used.

Each cardinality commits eight incoming messages. Rows show all eligible delivery contributions, including the configured muted/disabled/blocked/self exclusions; SQL counts are **eligibility statements**, excluding seeding and ordinary message writes.

| Accounts | Active rooms | Required / delivered | Eligibility SQL | Delivery median ms | p95 ms | p99 ms | Maximum ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | 48 / 48 | 1 | 45.826 | 83.545 | 83.649 | 83.649 |
| 50 | 1 | 232 / 232 | 2 | 154.342 | 208.210 | 208.359 | 208.388 |
| 100 | 3 | 480 / 480 | 1 | 198.995 | 212.195 | 212.658 | 212.728 |
| 250 | 3 | 1248 / 1248 | 1 | 285.859 | 292.803 | 293.814 | 293.979 |
| 500 | 3 | 2488 / 2488 | 1 | 169.560 | 177.874 | 179.130 | 179.440 |
| 1000 | 3 | 4984 / 4984 | 1 | 224.845 | 239.137 | 241.485 | 242.079 |

The primary workload kept **1000 accounts across 3 rooms** active for **30.007 seconds**, committing 200 messages. The mixed preferences/blocking workload initially had **623 eligible viewers**. All **124433 required contributions arrived DURING input**; **0 starved viewers**, 0 contributions after input, 0 remaining required updates. Separately measured settling was 0.214ms.

Real committed changes occurred during input: committed-room-mute at 9.016s; committed-global-disable at 15.021s; canonical-membership-removal at 21.042s. 2 not-yet-delivered contributions ceased to be required after their own authority/preference withdrawal; other viewers continued. Those cancellations are explicit rather than counted as delivered. The queue subsequently passed committed mute/global-disable/removal suppression, recovery with no historical alert replay, and delivery of new post-recovery messages.

Sustained contribution delivery was median/p95/p99/maximum **92.100 / 111.194 / 132.895 / 159.033ms**. The 200 sustained eligibility statements served 124433 required contributions. Across all stages, 211 statements served 136394 eligible events: no per-recipient SQL pattern, 0 lookup failures, 0 incorrect events and 0 duplicate deliveries.

Immediate first-card controller presentations (5354 samples) measured median/p95/p99/maximum **167.351 / 288.425 / 292.966 / 293.984ms**, below the controlled one-second target. These are simulated controller timings, not DOM rendering. Required-event latency starts before the synthetic INSERT, so it conservatively includes its commit cost. Intentional room pacing and later pending promotions are not misreported as immediate first-card timings.

The final retained cohort observed 118827 aggregated events and 7463 card presentations. The publisher completed 211 passes, abandoned 0, overflowed 0 times and reached at most 8 pending IDs; each simulated client reached at most 3 pending rooms. The publisher retained at most 1869 authority records, below its 4096 bound. All three busy rooms and all continuously eligible viewers made progress. Same-profile duplicate suppression is proven in the controlled browser suite, not inferred from a synthetic single-owner client. Independent profiles/devices may each legitimately present an eligible notification.

Maximum timed synchronous publication batch was **8.023ms**, below the 20ms target; maximum individual presentation receive was 0.768ms. No timed publication batch exceeded 50ms. Whole-process event-loop delay was p95 19.186ms, p99 24.494ms and maximum **85.524ms**. This wider interval includes fixture construction, measurement-oracle work and runtime scheduling. Its maximum remains **unattributed**: it is neither an 85ms measured publication batch nor evidence of a particular GC/database/host cause. Further attribution needs profiling; the timed scheduler evidence must not be substituted for that broader measurement.

Maximum sampled Node RSS was 360.03 MiB; maximum heap used 192.50 MiB. Node CPU was 6.078s user plus 0.218s system, excluding PostgreSQL CPU. Oracle/fixture storage contributes to these figures; they are not retained production-state measurements or a production-capacity claim.

After cleanup: publisher pending/dedupe/authority/index/security collections **0**, all three publisher timers and active work **false**, simulated-client retained resources **0**, and the owned schema/pools removed. This is per-run cleanup evidence; final whole-environment cleanup is recorded below.

All 492 native source snapshot entries remain unchanged at SHA-256 `5750cbe29a33342a834420856a7b406441815be873e785520af12c6b246d0092`, build `j6nmQPr-xY0TEJOQ9c2gU`. The separate benchmark workload and named dependencies are verified in `dist/ts-chat-013/finalsourceaudit.json`.

## Existing unread benchmark regression

The unchanged `npm run chat:benchmark:unread` completed in 390.523s (391.384s including its command wrapper), with normal PostgreSQL triggers and no concurrent heavy validation. An independent audit recomputed both targets from samples: 50 rooms with 10,000 messages each, summary p95 **169.108ms < 200ms**; read advancement p95 **31.251ms < 100ms**. All 18 summary cells retained 11 SQL statements per request. The six participant cohorts, exact 1006 accounts / 106 rooms / 2296 memberships / 595730 messages, 105 monotone read operations and 25 concurrent snapshot cycles passed. Captured bilateral-block scans executed at most once each.

The half-blocked summary p95 was 194.719ms, p99 232.191ms and maximum **332.028ms**; read advancement maximum was **101.070ms**. Passing p95 targets does not imply every request stays below those thresholds. The separate short unread reconciliation workload covered **82/100 required updates during input and 18 afterward**, with zero incorrect counts or lost final updates; maximum delivery was 541.045ms and final-update delay 469.755ms. A 1000-signal reconnect burst caused one request; five offline messages recovered in 356.500ms. Maximum active request / queued follow-up / timer was 1/1/1; all retained controller resources and independently checked schemas/connections were zero afterward. Sampled RSS was 128.863 MiB; whole-process event-loop p95/maximum was 16.105/25.690ms.

This is a latest local regression observation, not a controlled before/after improvement claim. See the [unread benchmark guide](chat-room-unread-benchmark.md) and ignored `final-unread-benchmark/report.json`, `final-unread-benchmark-audit.json` and `final-unread-benchmark-summary.md`.

## Deployment and rollback

Apply migration 030 with the new restricted web grants in the same controlled change before returning traffic. Realtime needs SELECT on the new decision/revision/timestamp columns, room name and message creation time; it needs no preference writes, message body or private cursor. Web needs its existing authentication/domain grants plus own-preference SELECT/INSERT/UPDATE and room-preference DELETE for new admissions/account retirement, with the new invoker functions. Preserve prior grants and migration 029 compatibility.

Deploy compatible realtime consumers and verify readiness, then web. Migration 030 adds a separate optional event; older listeners reject that unknown type without altering any existing event. Keep new preference writes unavailable until compatible consumers are ready. For rollback, restore compatible web before realtime, preserve additive data/migration history and do not reset consent/mutes/cursors or replay messages. Rebuild web for the intended realtime URL; this ticket's browser builds use isolated loopback ports.

## Limitations

These are local synthetic and controlled native-browser measurements, not production scalability evidence or 1000 rendering browsers. No external group push/email delivery or human screen-reader/hardware speaker quality claim is made. Alerts occupy a normal-flow region and do not force scrolling; a reader far down a long page keeps existing unread navigation and polite announcements rather than an overlay or forced scroll. Optional alert recovery intentionally omits historical floods; durable unread is the offline source of truth.

## Development failures and qualification

Failed development attempts remain in the ignored execution ledger; none is substituted for a final pass. Corrections included TypeScript export/nullability fixtures, ES2017-compatible BigInt construction, restoration of the strict 2048-byte event parser, the connection-barrier test argument, and a synchronous PostgreSQL assertion. Two full database attempts reported 430/431 because the additive table needed an explicit current-schema allowlist, then a separate historical migration-025 allowlist. The final full database run passed 431/431 with both strict checks retained.

Native browser development also exposed the product eligibility/reset, sound-budget and foreground-handoff defects described above. Other failed probes involved independent-device expectations, API logout followed by stale rendered account state, retained CDP WebSocket objects, expected private recovery-journal changes after deliberate blocks, and browser callback serialization. Those fixture corrections preserve explicit privacy, physical-transport, positive-audio and cleanup assertions. Superseded browser passes are excluded from the three final executions. The separate invalid multi-sample unit timestamp was corrected and requalified by the complete 1017-record chat suite.

The first broad unread-browser attempt stopped in scenario I with an aggregate native cleanup error (9 passing records, 2 failed including the parent). The original TAP output did not retain the nested cleanup phase, so its cause cannot be attributed to a particular deadline or browser component. Its owned native profile and realtime resources were nevertheless removed. A separate launch/context/page/close probe passed; an unchanged full-suite rerun with an additional sanitized nested-error reporter was used for final qualification. No cleanup exception was ignored and no assertion or timeout was weakened.

Final environment cleanup initially reported `No such container` from a redundant `docker rm`: the disposable container had been created with `--rm` and removed itself when stopped. Independent Docker unmount/destroy events and subsequent container/volume absence checks confirmed its exact anonymous volume was removed. The final cleanup proof also verifies all three database audits, preserved original containers and released ports.

## CI private-wire fixture correction

The first GitHub Actions run on commit `546721aa1b83264a6c40e3e1584e10d9afd3826b` passed its complete application job but failed the private database job. An older permission regression placed the new `chat:notifications-reset` packet in an exact private-conversation event array. Local reproduction recorded 3/9 passing and 6 failed records, including consequential failures after the first block assertion interrupted its scenario. The secondary always-cleanup step also rejected because the performance seed had not run.

Only `tests/integration/messaging-reply-permissions.test.ts` changes in the correction: group resets are captured separately, validated strictly as exactly `{version:1,roomId:null}`, and checked for each affected recipient. Unrelated accounts, uncommitted changes, no-op changes and rollbacks must receive zero group resets. Existing exact private-event expectations are preserved; an unexpected group new-message notification still fails. The focused corrected regression passed **9/9**, targeted ESLint passed, and `messaging:typecheck` passed. The complete `npm run messaging:test:db` then passed **269/269** in **187.594s**, with natural exit 0 and zero skips/cancellations. The focused nine records are not added again to the selected aggregate below.

No product, native-browser fixture, benchmark or runtime dependency changed. This integration file is outside the declared 492-entry native manifest; all 492 entries, the build ID, nine benchmark dependencies and the separately reviewed React unit fixture still match. Three browser qualifications and measured performance therefore remain applicable. Final proof: `final-after-ci-fix-source-proof.json`. Exact-head CI is checked again on the new corrective commit; its final result belongs to the delivery report.

## Final command ledger

All **23 required command families plus 6 applicable additional families** passed: **31/31 qualified invocations**, including the three consecutive notification browser runs. Their Node summaries contain **3309 passing records**, with zero final failures, skips or cancellations. This count includes aggregate parents, nested tests and the three qualified repetitions; it is not a count of unique assertions. Earlier failures remain explicitly excluded and retained in the development ledger.

The additional families are `perf:typecheck`, `realtime:build`, and the private database, browser, push and email checks. Push/email use controlled fixture transports, not external recipients. The initial ignored push-runner preflight used an obsolete default import from the installed ESM `web-push` package and failed before npm/test startup; correcting it to the installed named export required no repository source change. `npm test` is a separate GitHub Actions command, not a claimed local execution.

| Command | Result | Passing records | Seconds | Evidence label |
| --- | --- | ---: | ---: | --- |
| npm run lint | PASS | - | 51.799 | final-lint-v2 |
| npm run chat:typecheck | PASS | - | 24.643 | final-chat-typecheck-v3 |
| npm run chat:check:locale | PASS | - | 1.522 | final-chat-check-locale |
| npm run chat:test | PASS | 1017/1017 | 109.327 | final-core-chat-test-v2 |
| npm run chat:test:db | PASS | 431/431 | 192.436 | final-chat-db-v2 |
| npm run realtime:typecheck | PASS | - | 22.037 | final-v2-realtime-typecheck |
| npm run realtime:client:typecheck | PASS | - | 21.272 | final-v2-realtime-client-typecheck |
| npm run realtime:test | PASS | 757/757 | 86.790 | final-core-realtime-test |
| npm run realtime:test:db | PASS | 98/98 | 42.479 | final-realtime-db |
| npm run messaging:typecheck | PASS | - | 11.625 | ci-final-messaging-typecheck |
| npm run messaging:test | PASS | 548/548 | 47.006 | final-core-messaging-test |
| npm run messaging:test:db | PASS | 269/269 | 187.594 | ci-final-messaging-db |
| npm run chat:test:directory | PASS | 23/23 | 128.269 | final-browsers-chat-test-directory |
| npm run chat:test:membership | PASS | 12/12 | 56.493 | final-browsers-chat-test-membership |
| npm run chat:test:messages | PASS | 9/9 | 35.693 | final-browsers-chat-test-messages |
| npm run chat:test:live | PASS | 12/12 | 71.922 | final-browsers-chat-test-live |
| npm run chat:test:reliability | PASS | 1/1 | 147.224 | final-browsers-chat-test-reliability |
| npm run chat:test:occupancy | PASS | 8/8 | 56.677 | final-browsers-chat-test-occupancy |
| npm run chat:test:typing | PASS | 12/12 | 105.214 | final-browsers-chat-test-typing |
| npm run chat:test:unread | PASS | 20/20 | 106.977 | final-browsers-chat-test-unread-diagnostic-2 |
| npm run chat:test:notifications | PASS | 16/16 | 41.360 | notifications-positive-qualifying-1 |
| npm run chat:test:notifications | PASS | 16/16 | 42.208 | notifications-positive-qualifying-2 |
| npm run chat:test:notifications | PASS | 16/16 | 41.631 | notifications-positive-qualifying-3 |
| npm run chat:benchmark:notifications | PASS | - | 48.870 | notifications-benchmark-final-2 |
| npm run chat:benchmark:unread | PASS | - | 391.384 | final-unread-benchmark |
| npm run build | PASS | - | 16.730 | web-build-final-8 |
| npm run perf:typecheck | PASS | - | 16.249 | final-v2-perf-typecheck |
| npm run realtime:build | PASS | - | 12.092 | final-realtime-build |
| npm run messaging:test:browser | PASS | 20/20 | 101.484 | final-browsers-messaging-test-browser |
| npm run messaging:test:push | PASS | 17/17 | 243.097 | final-browsers-messaging-test-push |
| npm run messaging:test:email | PASS | 7/7 | 82.585 | final-browsers-messaging-test-email |

`git diff --check`, `git diff --cached --check` and the complete intended branch diff were reviewed before commit. No env files, generated logs, screenshots, database credentials or benchmark artifacts are staged.

## Final resource cleanup

Every qualified browser invocation terminated naturally and closed its owned fixture, realtime listener/server, sockets and pools. Final independent SQL checks across all **three** disposable test databases found **0 fixture schemas, 0 other client backends and 0 temporary roles**. The exact ticket-labelled test container and its owned volumes were stopped and removed after validation. All four pre-existing containers were preserved. Test ports **64898, 64921 and 64922** were rebound successfully, and the generated private database configuration was removed. Normal application configuration and the ordinary development database were preserved.

Proof: ignored `cleanup-database-proof.json` and `cleanup-container-proof.json`, plus the per-run shutdown reports. Large generated evidence remains under ignored `dist/ts-chat-013`; permanent regression tests and measured summaries are committed. Final GitHub SHA/PR/Actions/mergeability results belong to the delivery report and `delivery-proof.json`. There are no outstanding local validation commands.

The CI correction used a freshly created second disposable environment. After its final private-database run, independent checks again found zero fixture schemas, other client backends or temporary roles in all three test databases. Its exact owned volume names were recorded before stop and verified absent afterward, with the original four containers preserved and all test ports released. The generated correction credentials were removed. Additional proof is retained under `dist/ts-chat-013/ci-correction/cleanup-*.json`.
