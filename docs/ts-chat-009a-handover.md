# TS-CHAT-009A — Live messaging reliability and recovery corrections

The original R01–R07 implementation and validation below describe reviewed commit `0c60de90000bbfe0af4bfab1049bbeff59dfef2a`. Newly executed R08–R10 follow-up results are recorded separately in the final review corrections section at the end; historical passes are not substituted for current verification.

Reviewed baseline: `14d141379e74464c1887d4a060dd87200c3a5624`. Delivery branch: `fix/ts-chat-009a-live-messaging-reliability`. This ticket prepares an open PR for independent review before TS-CHAT-010; it does not merge or deploy.

## Findings and corrections

| Finding / original defect | Root cause | Files | Correction | Regression / verification |
| --- | --- | --- | --- | --- |
| CHAT-R01: ordinary live traffic exhausts read allowance and stops updating | Separate authority/history reads and insufficient pacing; no Retry-After recovery | `message-api.ts`, `message-repository.ts`, `message-types.ts`, new `/messages/reconcile/route.ts`; client `controller.ts`, `transport.ts`, `live-refresh.ts`, `retry-after.ts` | One bounded authorized reconciliation transaction; 2.1-second automatic start spacing; one running request plus one pending intent; bounded Retry-After parsing and guarded timer catch-up; changed visibility resets within the same request | HTTP bounds/projections/origin tests; real PG permission/cursor/block/rejoin/session tests; deterministic two-active-tab 120-hint/60-second and cooldown/drain/revocation tests; sustained real browser/PG run recorded below |
| CHAT-R02: a successful send becomes uncertain after blur/history failure | Active send attempt outlives successful ACK | `controller.ts` | ACK immediately finishes the send; safe provisional message remains independent of history; fetched frontier advances only from fetched pages | ACK then conceal; history failure then conceal; original-UUID lost-ACK retry; intervening peer ordering tests pass |
| CHAT-R03: rapid focus leaves verification stuck | Running-request boolean discards a newer verification request | `workspace.tsx` | Abort/epoch guards and one latest pending verification; hidden, BFCache, StrictMode, local suspension and unmount fencing | Actual React delayed-session, blur/focus, hidden/BFCache, StrictMode, account-switch and unmount regressions pass |
| CHAT-R04: source-capacity exhaustion clears valid access/draft | Rejected source later looks like confirmed denial | `realtime/src/messaging/room-manager.ts`, `realtime/src/socket.ts`, `use-realtime-room-messages.ts` | Temporary UNAVAILABLE, lazy admission using the existing server-owned socket identity, no rejected identity map; five bounded same-connection retries | maxSources=1 admission/release tests; HTTP/draft preservation, same-connection retry, bounded retry teardown and confirmed-loss hook tests pass |
| CHAT-R05: five rejected sends block new work; no dismissal | Explicit rejection and unknown persistence share a queue | `controller.ts`, `transport.ts`, `workspace.tsx` | Trusted status/code/body classification; rejected text remains editable; only unknown outcomes retain UUID/body reminders; accessible dismissal; send cooldown enables user action without autosending | Five real typed rejections do not fill unknown slots; malformed/non-JSON rejection is ambiguous; exact-UUID retry, dismissal, updated drafts and no-autosend tests pass |
| CHAT-R06: accented search/deduplication differs by database locale | Default PostgreSQL lower() relies on actual locale; stored recipient names lacked matching normalization | `locale-compatibility.ts`, `search-normalization.ts`, `directory-repository.ts`, `invitation-repository.ts`, `invitation-api.ts`, `scripts/check-chat-locale.ts` | Explicit verified UTF8/locale prerequisite; SELECT-only compatibility command; consistent NFC and whitespace normalization for stored/search recipient names; unchanged literal matching, privacy and C/UUID ordering | Actual PostgreSQL 17 C.UTF-8 probes and Unicode directory/filter/recipient/cursor/privacy tests pass; plain C is explicitly reported unsupported |
| CHAT-R07: radio aria-invalid lint warning | Invalid ARIA property on implicit radio role | `chat-tutor/room-form.tsx` | Native radio group, fieldset/legend and linked validation feedback; no suppression | Actual form validation/group/error test and warning-free lint |

## Architecture and security

The existing authenticated per-tab realtime connection and PostgreSQL notification listener remain in use. Message bodies still travel only over protected HTTP. No new provider, queue, Redis, socket client, storage of drafts/bodies, receipt/unread behavior or external notification integration is added.

Reconciliation takes at most 200 unique retained UUIDs, one authenticated before/after checkpoint and a page limit of 100 within the existing 64 KiB JSON transport bound. Initial/reset pages remain 50. Exact trusted Origin, strict fields, current Better Auth actor/session and original opaque context are enforced. Canonical transaction locks fence account/profile/identity/session, room/admission and block changes across retained-ID filtering and page construction. Even discarded reset cursors retain actor/session/room/direction/admission validation. Safe DTO projection excludes internal identity, generation, sequence and read-state data.

The durable account allowance remains 120 reads and 30 sends per 60 seconds; tabs/sessions cannot increase it. Every reconciliation consumes one read action. Automatic refresh starts are spaced by at least 2.1 seconds, retain one pending intent and stop during cooldown. Confirmed access loss overrides timers, clears protected state and prevents obsolete responses from restoring it. Temporary policy verification conceals presentation until authority is current. Unknown send outcomes keep the exact UUID/body; malformed proxy/application error responses cannot masquerade as proven rejections. Saved ACKs never provide a history frontier.

Retained canonical plus provisional messages are bounded at 200, provisional own messages at 20, unknown attempts at five. Dismissal is explicit, local and explains possible persistence; it never deletes a database message. No authored text is sent automatically after cooldown. Subscription retry delays are 1, 2, 4, 8 and 16 seconds, then foreground/manual verification can restart recovery without idle polling.

## Database and deployment prerequisites

No migration, extension, collation alteration, schema change, new grant or dependency is required by 009A. Existing pending migrations through 025 remain the baseline requirement. No old migration is edited. No production/Railway database was inspected or modified.

Run `npm run chat:check:locale` with the intended `DATABASE_URL` before rollout. The command uses a read-only transaction and reports encoding, locale/provider, recorded/actual collation versions and actual Unicode comparison probes without printing the connection URL. A verified PostgreSQL 17 UTF8 `C.UTF-8` database passed all nine probes. An independently initialized UTF8 plain `C` database failed accented case, non-Latin case, filter, deduplication and recipient probes and exited 1 as expected. Unsupported configurations require a separately reviewed database plan; this ticket does not silently change production locale. There is no per-query runtime locale guard.

Two newly owned PostgreSQL 17 containers used loopback ports 64883/64884. The original five containers and normal application database were preserved. Credentials, command evidence, screenshots and build output remain ignored and are excluded from the commit.

Final guarded cleanup passed for both exact owned containers and anonymous volumes. Each of their three databases had zero remaining fixture schemas, clients or temporary roles before stop; local web/realtime ports were free. The original five containers and cached PostgreSQL image were preserved, and no database operation ran after either container stopped.

## Executed validation

| Final command | Passed | Failed | Skipped | Result |
| --- | ---: | ---: | ---: | --- |
| `npm run chat:typecheck` | — | — | — | Pass, including new browser test |
| `npm run realtime:typecheck` | — | — | — | Pass |
| `npm run realtime:client:typecheck` | — | — | — | Pass |
| `npm run chat:test` | 581 | 0 | 0 | Pass |
| `npm run realtime:test` | 493 | 0 | 0 | Pass |
| `npm run chat:test:db` | 339 | 0 | 0 | Pass, C.UTF-8 |
| `npm run realtime:test:db` | 76 | 0 | 0 | Pass |
| `npm run chat:test:messages` | 9 | 0 | 0 | Pass, production build |
| `npm run chat:test:live` | 12 | 0 | 0 | Pass, same production build |
| `npm run chat:test:reliability` | 1 | 0 | 0 | Pass, same production build, 145.01 seconds |
| Focused `tests/integration/chat-locale.test.ts`, C.UTF-8 | 5 | 0 | 0 | Pass; also included in full chat DB suite |
| Focused locale tests, plain C | 1 | 0 | 1 | Detection passes; Unicode functionality intentionally skipped as unsupported |
| `npm run chat:check:locale`, C.UTF-8 / C | — | — | — | Expected exit 0 / 1 respectively |
| `npm run lint` | — | — | — | Pass, zero warnings |
| `npm run build` | — | — | — | Pass with network-enabled font download |
| `npm run realtime:build` | — | — | — | Pass |

Earlier failed development reproductions, a malformed assertion in the new integration test, a lint read racing browser-test file replacement, and an initial sandbox-restricted Google font download are recorded as development/environment failures, not passing checks. Successful checks are not repeatedly run without a changed dependency or concrete failure. The shared socket handler is covered by the realtime unit and real PG/Socket suites; the final application CI suite covers private messaging regressions. The unrelated long private-browser journey is not repeated locally.

## Observed performance and recovery

The current test explicitly exercised the original authority-plus-history operation against the unchanged production HTTP/account budget, rather than claiming a newly run historical application build. It completed **59 two-request refreshes** before a genuine429, across 120 attempted HTTP reads including the rejection and the account's already-used allowance. The fixed operation uses one reconciliation request per refresh.

The fixed real-browser test persisted **120 individually timed incoming messages over 60,026.81 ms** using the existing canonical fixture persistence helper and two eligible authors; it measures the real durable read budget, not a 120-send HTTP workload. Two independently authenticated student browser contexts used **59 combined incremental/recovery reads**, excluding their four initial reads. Their final stream counts were 32 and 31 including initial reads; neither received429. The fixture performs foreground transitions and records native visibility/focus rather than overriding them. All three separate contexts actually reported visible/focused at all sampled points in this headless Chromium run, so both student sessions were receiving the stream. Deterministic tests separately enforce at most62 shared reads with two continuously active workspaces over the same 120-hint/60-second schedule.

A separate continuously foreground parent phase exhausted its real account allowance. A silent live reconciliation received **Retry-After:55**, retained the editable draft, and made no additional read during the bounded incoming-hint cooldown check. With no focus/manual refresh or additional hint, timer recovery completed after **55,162.17 ms**, retrieved the permitted stream and retained the draft. A second genuine browser cooldown was established and membership then revoked: all protected content and draft cleared. Final stable-ID assertions found **zero gaps, zero duplicates**, maximum **one active history request per browser**, unchanged private message/read/receipt/notification state and zero browser JavaScript errors. Final observed parent responses were 32 successful reconciliations and two genuine429s.

The existing required live suite was run once, including its unchanged controlled 3/10/25/50-connection assertions. Its 14 browser render observations measured submit-to-render p95/max **2,012.39 ms**, reflecting deliberate pacing; maximum accepted-to-render was **1,951.79 ms**. Each 12-message burst produced12 database notifications and three incremental browser reads, with one active history request per browser and five realtime database connections (pool4 + listener1). These local observations describe the pacing tradeoff and do not predict production capacity. The production build was reused for all three browser suites.

## Manual verification

1. Check the intended database with `npm run chat:check:locale`, then run the existing `npm run dev:all` setup. Use eligible tutor, adult student and parent profiles joined to the same room.
2. Send individually timed messages for at least 60 seconds. Keep a draft, change foreground tabs and verify automatic ordered catch-up with no duplicates; inspect that protected history uses POST `/messages/reconcile` and account-wide limits remain enforced.
3. When a genuine read429 occurs, verify the draft survives, hints do not repeatedly retry during Retry-After, and catch-up resumes without another hint. Revoke membership during a cooldown and verify all protected content/draft clears immediately.
4. Lose a send response and retry the same logical submission; verify one saved row. Switch tabs after a successful ACK but before history finishes and verify no uncertain reminder appears. Exercise explicit validation/posting/rate rejection, editable draft, Dismiss reminder and no automatic send after cooldown.
5. Rapidly blur/focus, hide/show, navigate back through BFCache and switch/sign out accounts while session/history responses are delayed. Current access must recover without manual refresh; obsolete content must stay concealed.
6. Validate tutor room visibility using keyboard selection and validation feedback. For deterministic capacity/HTTP error scenarios use the focused tests; the disposable sustained browser command is `npm run chat:test:reliability` with the same guarded CHAT_TEST_DATABASE_URL and local web/realtime origins as the existing live suite.

## Limits and review readiness

The local stream is a controlled correctness/recovery test, not a production capacity forecast. Browser foreground/visibility observations are reported explicitly; deterministic clocks separately exercise two continuously active workspaces. More than four active workspaces or unrelated account traffic can still reach the real shared allowance; guarded cooldown recovery handles that case. Repeated infrastructure failures remain temporary until another event or explicit verification; subscription retries stop after five attempts until foreground/manual verification. Drafts and reminders remain memory-only and are lost when their tab is destroyed. These are deliberate bounded recovery limits.

Final command counts, measured traffic and cleanup are recorded above. The verified commit, PR URL and completed GitHub CI status are provided in the PR and delivery response. The PR must remain open and unmerged for independent senior review before TS-CHAT-010.

## Independent senior review corrections — CHAT-R08, CHAT-R09 and CHAT-R10

This follow-up starts from reviewed commit `0c60de90000bbfe0af4bfab1049bbeff59dfef2a` on the existing branch and PR #4. The original results above remain historical evidence for R01–R07. No subsequent remote changes were present after fetch and fast-forward-only synchronization. These corrections remain within room-specific client code; no HTTP API, database schema/migration, realtime protocol, rate limit, dependency or deployment setting changes.

| Finding | Root cause | Correction and files | New regression coverage |
| --- | --- | --- | --- |
| CHAT-R08 | Confirmed rejection assumed the submitted body was still the editor value; typing another draft lost the original body | `controller.ts` keeps a separate bounded rejected-text collection; `workspace.tsx` and new `rejected-messages.tsx` provide selectable text, Restore, Copy and Dismiss, including a retained read-only draft after posting loss | `chat-review-corrections.test.ts` and actual React `chat-review-recovery-ui.test.ts`: delayed429/400/413/409/posting denial, newer draft preservation, empty-editor restoration, safe refusal to overwrite, copy/fallback/dismiss, cap enforcement, unknown UUID separation, cooldown/no autosend, temporary preservation and access clearing |
| CHAT-R09 | Deferred work resolved before its actual retrieval; only429 recovery continued multiple pages, while the hook could inspect an old snapshot | `controller.ts` owns continuation after each applied response; `use-realtime-room-messages.ts` coalesces external signals only. Existing2.1-second pacing, one active operation and one pending intent remain. Explicit older/initial navigation survives both successful work and a concurrent429 | Deterministic controller plus actual workspace/hook/scheduler/transport tests in `chat-review-reconciliation-ui.test.ts`: final ACK/change with100/101/120/350, mid-page429,40 queued hints, older DOM anchor/Jump, focus revalidation, malformed/non-progress responses, lifecycle cancellation and zero idle work |
| CHAT-R10 | An older allowedIds response filtered provisional ACKs that its request never evaluated | `controller.ts` captures the exact requested ID set. Only later server-acknowledged own messages under unchanged visibility/current generation are exempt from that earlier decision. Canonical retrieval merges by immutable ID; changed visibility/reset/denial clears provisional content | Held response→ACK(s)→earlier allowedIds→following429→canonical merge, intervening peer ordering, explicit evaluated rejection, changed fingerprint/reset, denial and equivalent fallback authority/read paths |

### Recovery and continuation policy

If a rejected submission is still the current draft, it stays there. If the editor is empty, its text is restored. If a different nonempty draft exists, both copies are retained separately. Restore fills only an empty editor or an identical draft; otherwise it explains how to copy or clear the editor without overwriting text. Restore never submits automatically, and a new submission uses a fresh UUID, including after an idempotency conflict. An earlier genuinely unknown send retains its original UUID/body even if a later retry receives a confirmed rejection.

Rejected recovery is limited to five items separately from the existing five uncertain sends. Before another fresh submission could require discarding a rejected item, sending is blocked with an explanation and explicit recovery/dismissal actions. Copy keeps the recovery item; Dismiss changes only local memory. No browser persistent storage or saved-message deletion is involved. Temporary failures retain recovery state; confirmed denial, sign-out/account change and disposal clear every copy and recovery control.

Automatic incremental continuation is scheduled from the response actually applied, including deferred ACK/subscription/reconnect/listener recovery and genuine429 recovery. The hook no longer owns a second page-draining loop. Missing cursors or repeated canonical IDs stop safely; fresh randomized cursor bytes do not prove logical progress. Database sequence ordering remains canonical, and client timestamps are never treated as ordering evidence. A fixed64-successful-page automatic-drain budget also prevents arbitrary fresh malformed IDs from creating permanent retrieval. If that budget is exhausted while more pages are still claimed, presentation enters a controlled temporary state with Check access again to continue from the fetched checkpoint. This limit does not affect the required350-message backlog.

Explicit older reading pauses catch-up with Jump to latest when applying newer pages would undo that reading position. Incoming pages that fit still append without evicting the anchor. The actual before-apply bottom measurement resumes automatic draining when the user scrolls back down. Session, account and policy verification also pass the saved pre-conceal reading position, protecting scroll-only readers who never chose Load older. Whole-block eviction retains a contiguous suffix bounded at200; a350-message backlog may leave fewer than200 canonical messages rather than manufacturing an intra-page cursor to fill exactly200. Current-context acknowledgements stay provisional only until canonical retrieval includes their immutable IDs. Send ACKs never advance the fetched history frontier. Confirmed loss, changed visibility/admission/account/session and obsolete-generation guards override every continuation or provisional-ACK exception.

### Newly executed reproduction and validation

Before production corrections, the three deterministic original reproductions all failed (3 failures,377ms): lost rejected text,120-message backlog stopping20 short, and a later ACK disappearing behind an earlier response. The separate actual React rejected-text reproduction also failed (1 failure,4.84s). The first integrated R09 baseline attempt was blocked by a temporary parallel state-shape transition and is not counted as a reproduced failure; the clean controller reproduction provides its before evidence.

After corrections, focused controller coverage passed42/42 (528ms); final affected-client coverage passed125/125 (24.75s), including14 rejected-text React and16 integrated R09 React regressions. Required100/101/120/350 backlogs reach the latest authorized message with exact contiguous retained order and no duplicates. Held earlier responses preserve later ACKs through429 and canonical deduplication. All tested idle/cancel paths return pending timer/request counts to zero. Additional older-reader cases cover sparse fitting messages, returning to bottom, and a full200-message scroll-only window across blur/backlog/focus verification.

Newly executed command wall times (historical R01–R07 results above are not included):

| Command / scope | Passed | Failed | Skipped | Wall time |
| --- | ---: | ---: | ---: | ---: |
| `npm run chat:test` at the first complete checkpoint | 648 | 0 | 0 | 38.45s |
| Final affected client tests, seven files listed below | 125 | 0 | 0 | 24.75s |
| `npm run chat:typecheck`, final source | — | — | — | 10.38s, pass |
| `npm run realtime:client:typecheck` | — | — | — | 23.56s, pass |
| `npm run lint` | — | — | — | 44.16s, pass, zero warnings |
| Final changed controller/workspace/test ESLint | — | — | — | 5.08s, pass |
| Final targeted-browser file ESLint | — | — | — | 3.92s, pass |
| `npm run build`, final focus correction | — | — | — | 14.65s, pass |
| `npm run chat:test:messages` | 9 | 0 | 0 | 30.20s |
| Affected persistent older-page browser scenario after correction | 2 | 0 | 0 | 17.93s |
| `npm run chat:test:live`, corrected run | 12 | 0 | 0 | 65.69s |
| `npm run chat:test:reliability` | 1 | 0 | 0 | 146.64s |
| Final-build `chat-live-review-browser.test.ts` | 1 | 0 | 0 | 30.36s |

The first full648-test checkpoint preceded the final queued-navigation and older/focus findings. Subsequent changes were verified through the affected suites rather than repeating unaffected directory/admin/private tests. The final125-test command was `node --import tsx --test tests/chat-message-controller.test.ts tests/chat-message-reliability.test.ts tests/chat-review-corrections.test.ts tests/chat-review-recovery-ui.test.ts tests/chat-review-reconciliation-ui.test.ts tests/chat-messages-ui-react.test.ts tests/chat-live-client.test.ts`. The existing GitHub workflow supplies final broader application and database regression checks.

The initial production build found an ES2017-incompatible dotAll regex in a new test; its equivalent character-class assertion fixed the build. The first live-browser run had6 passes/6 failures: the sparse older-reader regression caused scenarioG to fail and leave later scenarios in the wrong room/locked state, producing four downstream failures plus the parent failure. The production condition was corrected, a sparse62-plus1 regression added, and all12 existing live assertions passed unchanged. A final new browser fixture initially assumed whole-block retention would leave exactly200 rows; its setup was corrected to verify preserved anchors and the actual bounded window instead. It retains the stronger exact200-window React coverage. These failures are recorded as development failures, not final passing checks. A guarded lint invocation was also prevented from running while browser ports were busy; read-only lint subsequently ran successfully.

The current sustained run observed120 canonical fixture-persisted incoming messages over60,036.78ms,59 shared student-session reads, a genuine55-second Retry-After and automatic recovery after55,280.87ms. It found zero gaps/duplicates/browser errors and unchanged private state. This is a new execution of the existing controlled read-budget workload, not a production capacity or HTTP-send-throughput claim. The required browser suites reused the same compatible build; the final reading-position refinement receives its own final-build real-browser check rather than repeating unaffected suites.

The final-build targeted browser passed1/1: sparse62-row older history accepted a fitting incoming row without moving its anchor; returning to bottom drained350 new rows to a contiguous150-row latest window. A separate scroll-only150-row window survived120 messages during blur/focus without losing its anchor, and explicit Jump retrieved the latest50. It observed12 protected reads, maximum one active operation, zero final active operations, zero gaps/duplicates/JavaScript errors, and unchanged private state. The stronger exact200-row focus case is covered in the final React run. Both old and new security-context clearing paths remain verified.

Guarded cleanup removed only this follow-up's new container and anonymous volume after all three disposable databases had zero fixtures, clients or temporary roles. The five original containers, cached image and normal databases were preserved. No database operation ran after the owned container stopped. Generated build output, screenshots, credentials and command evidence remain ignored and excluded from the commit.

No unresolved R08–R10 finding remains in the executed scenarios. Remaining bounds are explicit: recovery text is memory-only; five rejected items block new submissions until restore/dismiss; an automatic drain claiming more after64 successful pages pauses for explicit verification. Whole-page retention may leave fewer than200 visible rows. All previously documented safeguarding, rate-limit and subscription-retry limits remain. This is ready for independent senior re-review; TS-CHAT-010 has not started. Commit/remote-head/CI details are reported on the existing PR #4 and in the delivery response; the PR remains unmerged and nothing is deployed.

## CHAT-R11 — explicit history navigation during realtime recovery

Reviewed baseline: `69ea3d9581184332b70508b5b1313f51bf5feeb1`; work continues on the existing branch and PR #4. Earlier results above are historical; the results here were newly executed for R11.

The pending-history merge preserved an initial request but allowed a silent newer hint to replace a queued explicit older request during429 cooldown. `controller.ts` now has one explicit merge helper and one bounded deferred-newer slot. The complete manual intent, non-silent presentation and reading-position callback survive; live activity is coalesced and promoted after manual navigation finishes. Failed in-flight retries also preserve any later queued explicit decision. Both slots use the existing single-flight scheduler/pacing/timer and clear on concealment, confirmed denial, disposal, controlled failure and the existing page-budget pause. No unbounded queue was introduced; rate/page/retention limits, public controller APIs and security contracts are unchanged.

The actual React Jump test also showed that a visible Jump button could only scroll locally while older navigation remained queued. The single `workspace.tsx` handler now routes deliberate Jump through the existing latest-page action, so it supersedes queued older work. Explicit Refresh remains distinct from silent live activity, and current permission verification/denial remains authoritative.

Before correction, the primary controller reproduction failed1/1 (371ms), and the actual workspace reproduction failed1/1 (4.56s): the post-cooldown request lacked the original before201/controller or before101/React checkpoint. After correction the React150-plus-one case displays **all151 authorized messages** in exact chronological order with the original anchor, maximum **one** active history request and **zero** remaining timers/requests, without another realtime signal.

New cases extend `chat-review-corrections.test.ts` and `chat-review-reconciliation-ui.test.ts`:40 hints during cooldown, no-signal control, Jump superseding older, explicit Refresh/retry ordering in both directions, revocation clearing drafts/recovery,200-message anchor/livePending/Jump behavior, and disposal/idle cleanup. Two prior R09 assertions now inspect the first post-cooldown navigation request rather than the last, because R11 requires a newer follow-up; exact cursor/body/anchor assertions remain and the follow-up is bounded. Prior R08–R10 behavior remains covered.

Newly executed final checks: `npm run chat:typecheck` passed (14.90s); the seven-file affected controller/React command from the preceding section passed139/139,0failed/0skipped (47.01s); changed controller/workspace/test ESLint passed with zero warnings (9.32s); `npm run build` passed once (15.77s). Focused coverage includes50 controller regressions and22 integrated reconciliation React cases. A nullable-state TypeScript error found during helper extraction was corrected with an explicit guard, without suppression. Initial React fixture timer/getter assertions were corrected before the final run; the actual Jump defect was fixed in production.

The existing targeted real-browser review regression passed1/1,0failed/0skipped (32.90s) on the single compatible production build. It verified sparse older-anchor preservation,350-message bottom catch-up, scroll-only focus recovery and explicit latest-page navigation, with maximum one active history request, zero final active requests, no gaps/duplicates/browser errors and unchanged private state. The disposable container/volume were removed after zero-client/fixture/temporary-role checks; all five original containers, cached image and normal databases were preserved, with no database operation after stop. Generated output, screenshots and credentials remain ignored and excluded from the commit.

No database migration, dependency, new environment variable, endpoint, realtime event, connection or persistent browser storage is introduced. Existing rate-limit and reading-window bounds remain. Long sustained workloads and unrelated database/admin/directory/private suites were not repeated; normal GitHub CI supplies broader regression checks. No unresolved R11 limitation was found in the executed cases; existing memory-only recovery, whole-page retention and finite-drain bounds remain documented above. Commit, remote-head and completed CI details are reported on the existing PR #4 and in the delivery response. The PR remains unmerged, nothing is deployed and TS-CHAT-010 has not started.
