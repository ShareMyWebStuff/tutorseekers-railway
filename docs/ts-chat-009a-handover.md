# TS-CHAT-009A — Live messaging reliability and recovery corrections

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
