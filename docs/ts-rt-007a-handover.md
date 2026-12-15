# TS-RT-007A corrective implementation report

This report records the corrective work against clean baseline `989c8bd`. All final validation results and verification limits are recorded below. No production database, `.env`, dependency/lockfile or live Railway resource is changed.

## 1. Executive summary

Three consistency defects are corrected within the existing HTTP/PostgreSQL/Socket.IO architecture: selected conversation refreshes survive unrelated inbox filtering; every conversation remains reachable through a bounded bidirectional cursor window; and direct-block/closure reply permissions reconcile across authenticated devices while authorized history remains readable. Existing safeguarding and server authorization remain authoritative.

## 2. Root causes

- **CR-001:** the realtime controller was stopped/restarted with the inbox key, and selected metadata/history depended on a filter-owned summary request. Filter cancellation could lose still-required work or suppress authoritative denial. Complete denial also needed to fence pending success responses and clear the selected URL/draft.
- **CR-002:** the old 300-row cap pinned the first 30 plus last 270 records after an older-page append. Middle rows disappeared even though the sole cursor had advanced beyond them. They could no longer be reached. One-way cursors could not retrieve evicted rows.
- **CR-003:** migration 009 covered supervised blocks and restricted read-access boundaries, but direct blocks and active/closed transitions could change `canReply` without changing historical read access. There was no corresponding targeted capability invalidation, and treating every forbidden send as complete access loss incorrectly removed readable history.

## 3. Implemented fixes

The coordinator belongs to the authenticated workspace/API scope. Selected requests own a separate abort/generation scope from filtered inbox work. A selected summary applies current metadata/history after selection/account/access guards even if its captured inbox key changed; only matching-scope inbox projection is accepted. Cancellation races adapters which ignore abort, and still-required invalidations remain coalesced/requeued with existing bounded retry/concurrency limits. Confirmed denial clears history, cached row, restricted draft and selected URL, cancels pending work and announces a generic unavailable message. Removal also purges the retained summary DTO/key/revision from the overlay map, leaving only numeric read metadata and a tombstone; a hidden cached preview cannot be reused after read loss. Temporary errors retain authorized history/drafts and retry within the finite policy.

The inbox uses deterministic `(lastMessageAt,id)` keysets in both directions. At most 300 contiguous rows remain in client state; pages evicted from an edge are reachable using the opposite cursor. The UI retains **Load more conversations** for older rows and adds **Load newer conversations**. Filter changes reset pagination and reject old results. Live summaries respect the current window boundaries, preserving selected history even when its row is promoted out of the window; list/body anchors remain separate from changing data.

Migration 010 publishes a minimal committed conversation-capability event for direct block insertion/deletion and active/closed status transitions. Current read policy resolves affected application users, then existing `conversation:changed` user-room signals cause HTTP summary/capability refresh. The browser obtains authoritative `canReply`; it never infers who blocked whom. Reply-only loss removes the editor, preserves readable history and follows memory-draft rules. Unblocking/reopening restores an editor without sending its draft. A rejected messaging send retains the existing generic `404/NOT_AVAILABLE` contract, reconciles current permissions and is never automatically retried as an unauthorized mutation.

## 4. Files and purpose

The final inventory was compared with Git: all 37 changed/new paths are documented once, with no differences. Existing migrations are preserved; no generated artifact or credential is part of the diff.

Created:

- `db/migrations/010_messaging_reply_permission_notifications.sql` — additive direct-block/status capability notifications.
- `docs/ts-rt-007a-handover.md` — corrective report, evidence matrix, validation and operational instructions.
- `shared/messaging-cursor.ts` — shared exact timestamp/UUID cursor encoding and validation.
- `tests/integration/messaging-pagination.test.ts` — real 1,000/330-record bidirectional access, tie, folder, boundary and indexed-query tests.
- `tests/integration/messaging-reply-permissions.test.ts` — real transaction, recipient, migration and multi-instance reply-permission tests.
- `tests/messaging-pagination.test.ts` — bidirectional window/race/retention regressions and removal of private DTOs before delayed read reuse.
- `tests/realtime-reply-permissions.test.ts` — capability event validation, handler and readiness regressions.

Modified:

- `README.md` — current corrective behavior, guide link and migration prerequisites.
- `benchmarks/messaging.ts` — sanitized capability-recipient and installed-trigger query plan measurements.
- `docs/messaging.md` — independent selected refresh, complete pagination and readable/reply-only behavior.
- `docs/realtime.md` — capability event flow, migration 010 readiness, deployment and rollback.
- `realtime/src/database.ts` — required enabled reply-permission triggers in readiness.
- `realtime/src/notifications/dispatcher.ts` — allowlisted capability-change dispatch.
- `realtime/src/notifications/handlers.ts` — targeted current-readable-member capability invalidation.
- `realtime/src/notifications/messaging-store.ts` — bounded current-policy recipient lookup.
- `shared/messaging.ts` — bidirectional conversation response cursor contract.
- `shared/realtime/database-event-types.ts` — exact internal capability-change event type.
- `shared/realtime/database-events.ts` — exact-key runtime validation of the new internal event.
- `src/app/messages/messages-workspace.tsx` — selected URL/private-state cleanup, retained selection on filters and graceful reply-only denial.
- `src/components/messaging/conversation-list.tsx` — newer/older controls and visual scroll-anchor preservation.
- `src/hooks/messaging/use-conversation.ts` — access-version fences against delayed successful history/metadata.
- `src/hooks/messaging/use-conversations.ts` — bounded contiguous bidirectional windows, scoped live projection and private overlay DTO purging.
- `src/hooks/messaging/use-messaging-realtime.ts` — selected request ownership independent of obsolete inbox filters.
- `src/lib/messaging/api.ts` — bounded validated directional cursor request handling.
- `src/lib/messaging/client/api.ts` — directional 30-row page requests and response validation.
- `src/lib/messaging/client/live-state.ts` — stable contiguous window/boundary helpers.
- `src/lib/messaging/client/messaging-realtime-controller.ts` — cancellation/requeue and newer-pending-work preservation.
- `src/lib/messaging/views.ts` — deterministic newer/older authorized SQL keyset queries.
- `tests/browser/messaging-browser.test.ts` — stronger retained-selection/cleared-denial assertions for the required UX changes; baseline 20 retained.
- `tests/browser/messaging-live-browser.test.ts` — nine corrective real-browser cases; baseline 27 retained.
- `tests/browser/realtime-browser.test.ts` — migration 010 fixture prerequisite; baseline 15 retained.
- `tests/integration/realtime-auth.test.ts` — migration 010 readiness fixture compatibility.
- `tests/integration/realtime-notifications.test.ts` — migration 010 notification fixture compatibility.
- `tests/messaging-live-client.test.ts` — real React selected/filter/denial/late-response and permission-refresh regressions; correct defective-window expectations.
- `tests/messaging-realtime-controller.test.ts` — filter/cancellation/concurrent invalidation regressions.
- `tests/realtime-messaging-sync.test.ts` — preserve existing server delivery/contract checks with the capability-store interface.
- `tests/realtime-unread-notifications.test.ts` — preserve existing unread semantics with the new event/readiness contract.

## 5. Migration, deployment and rollback

`db/migrations/010_messaging_reply_permission_notifications.sql` adds `messaging_notify_reply_permission_changed()` and two enabled triggers: `messaging_block_reply_permission_changed` and `messaging_conversation_reply_permission_changed`. It changes no conversation/message/cursor/archive/block/guardian records and adds no table or privilege. Direct pair enumeration starts from indexed active memberships; status transition targeting uses the affected conversation directly.

Actual PostgreSQL tests in `tests/integration/messaging-reply-permissions.test.ts` applied 010 to both clean and populated 009 fixtures. They verified preservation of conversations, messages, read cursors, archives, blocks and guardian links, and confirmed readiness fails when either new required trigger is missing or disabled. The migration/permission tests passed as part of the final 113-case messaging database suite.

The internal exact event is `conversation.capabilities_changed` with a conversation UUID plus the existing version/eventId/timestamp envelope. It carries no block details or private text. Current authorization resolves at most three readable members, and the existing public `conversation:changed {version:1,conversationId}` remains unchanged. No new browser event, socket, room, pool or global broadcast is introduced. Direct reply-only changes do not unnecessarily invalidate unread totals; supervised/restricted read loss retains migration 009 behavior.

Use the normal migration runner before deploying the updated realtime binary; `/ready` now verifies both new triggers. Verify readiness/subscription, deploy the web update and check two-profile reply permissions. Existing narrow grants, origins, URLs and environment variables remain sufficient. No manual Railway SQL or infrastructure change is required.

Prefer rolling binaries back while retaining additive schema. If retiring 010, coordinate a compatible older realtime binary and a reviewed forward migration removing only its two triggers and function. Do not rewrite applied migrations or reset tables/history. Removing required triggers while the current binary remains deployed intentionally fails readiness. See [deployment prerequisites](realtime.md#postgresql-notifications).

## 6. Acceptance criteria and evidence

Every criterion below has supporting final implementation and executed unit, real-PostgreSQL or real-browser evidence. All cited corrective browser cases passed in the final 36-test run.

| Criterion | Evidence | Final status |
| --- | --- | --- |
| AC-001 incoming during search | Live: delayed selected summary survives search, then saved incoming body appears without refresh | PASS |
| AC-002 pending refresh during folder switch | Live: held selected summary survives Unread transition; URL/history/draft remain selected | PASS |
| AC-003 revocation during search | Live: held actual denied summary clears private DOM/draft/URL during search | PASS |
| AC-004 delayed success cannot restore | Live: earlier authenticated 200 detail response released after denial; no history/draft/URL restoration; restored read access starts with an empty draft | PASS |
| AC-005 rapid selection/out-of-order completion | `tests/messaging-live-client.test.ts`: obsolete selected adapters cannot populate/block another selection; late account disposal is fenced | PASS |
| AC-006 concurrent invalidations | `tests/messaging-realtime-controller.test.ts`: newer invalidations survive exhausted failures/denied work; preserved real 10/25-message ordered/deduplicated bursts | PASS |
| AC-007 transient failure recovery | Live: one interrupted summary retries automatically without clearing readable history or draft; preserved reconnect cases | PASS |
| AC-008 draft/focus/caret | Both held-summary filter cases assert exact draft, focus, selection and selected URL | PASS |
| AC-009 all 330 reachable | Real live 330 fixture traverses both directions; expected ID sets, contiguous windows and unique rows | PASS |
| AC-010 1,000 bounded/reachable | `tests/messaging-pagination.test.ts` and `tests/integration/messaging-pagination.test.ts`: 1,000 records both directions; browser retains at most 300 rows | PASS |
| AC-011 live updates on older pages | Live: older selected row promoted, history/draft/anchor retained, both directions still reach all 330 | PASS |
| AC-012 tied timestamps | Live fixture groups three identical timestamps and compares full timestamp/UUID oracle; database cursor regressions | PASS |
| AC-013 stale search | Live: delayed previous search response released after newer search; all current IDs belong to new query | PASS |
| AC-014 archive/read folder membership | Preserved fallback/live archive restoration and Unread cases; pagination filter regressions | PASS |
| AC-015 direct block | Live: real repository block removes enabled editors on independent student sessions automatically | PASS |
| AC-016 readable history retained | Live block and forbidden-send cases retain the exact saved body and selected URL | PASS |
| AC-017 unblock | Live: repository unblock restores authorized editors/drafts without submission | PASS |
| AC-018 closure | Live: actual committed closed status removes editors on student/peer/tutor while history remains | PASS |
| AC-019 reopen | Live: active status restores all authorized editors; persisted message count unchanged | PASS |
| AC-020 multiple devices | Independent contexts update; one disconnects while permission restores then reconciles on reconnect; two actual realtime instances in PostgreSQL tests | PASS |
| AC-021 server rejection race | Live: held capability notification leaves old editor briefly usable, real send returns `404`/`NOT_AVAILABLE`, one POST only, history retained, no mutation retry/auto-send after restore | PASS |
| AC-022 supervised safeguarding | Preserved guardian/minor live revocation plus existing/current PostgreSQL supervised permission tests | PASS |

## 7. Automated validation

The ticket baseline reports 590 standard tests, 96 messaging database tests, 30 realtime database tests and 27 live browser tests (743 across those four commands). Other focused suites overlap those tests and must not be summed as independent coverage.

The final comparable four-command total is 803 (624 standard + 113 messaging database + 30 realtime database + 36 live browser), an increase of 60 over 743 confirmed by the final live repeat. The separate 20-case HTTP fallback and 15-case realtime browser suites are also recorded below; focused 223/366 totals overlap standard coverage.

| Command / layer | Existing baseline | New regression coverage | Passed / failed / cancelled / skipped |
| --- | ---: | --- | --- |
| `npm test` | 590 | 34 added controller/history/filter, pagination and capability regressions | 624 passed / 0 failed / 0 cancelled / 0 skipped |
| `messaging:test` | 192 | Focused overlapping policy/client/pagination checks | 223 passed / 0 failed / 0 cancelled / 0 skipped |
| `realtime:test` | 363 | Focused overlapping server/transport/capability checks | 366 passed / 0 failed / 0 cancelled / 0 skipped |
| `messaging:test:db` | 96 | 17 added: nine reply-permission/migration and eight real paging checks | 113 passed / 0 failed / 0 cancelled / 0 skipped |
| `realtime:test:db` | 30 | Existing real authentication/listener coverage preserved with 010 | 30 passed / 0 failed / 0 cancelled / 0 skipped |
| `messaging:test:live` | 27 | Nine corrective subtests; all original behavior checks retained | 36 passed / 0 failed / 0 cancelled / 0 skipped, 111.802 seconds |
| `messaging:test:browser` | 20 | Existing HTTP fallback retained; stronger required URL/notice/selection checks | 20 passed / 0 failed / 0 cancelled / 0 skipped, 68.548 seconds |
| `realtime:test:browser` | 15 | Existing auth/polling/device/privacy checks; migration 010 installed | 15 passed / 0 failed / 0 cancelled / 0 skipped, 22.460 seconds |
| Lint, messaging/realtime/client types, realtime build, production build | Required | Final production source | All PASS |

RED/GREEN evidence was collected for selected search survival, denial after filter changes, obsolete selected adapters, newer invalidations surviving exhausted failures/denied workspace work, finite cancellation requeue, current HTTP 401 routing, late selected success after local archive, and fresh write-denial permission supersession. All 45 focused selected/controller tests pass. Sixteen paging/privacy regressions include 330/1,000 forward/back traversal, folder/search/tie/boundary guards and five later concurrency guards: four were reproduced RED for refresh/page completion in either order and live edge eviction in either direction, then passed after the fix; the busy guard prevents an old cancellation unlocking active paging. The final cache audit reproduced RED when a delayed read acknowledgement reused a retained summary DTO after removal. Purging the overlay DTO/key/revision made that regression GREEN while retaining numeric read markers/tombstones and allowing fresh authorized restoration without cursor regression. The combined 78 selected/controller/paging/unread checks pass.

An initial fallback run timed out in one subtest because its old unavailable-text matcher excluded the required new generic notice; the expectation was strengthened to require the accessible no-longer-available status and cleared denied URL while retaining both private-body absence checks. Its complete rerun passed all 20. A new denied-send assertion initially expected HTTP 403 rather than the existing `404`/`NOT_AVAILABLE` contract; the strict oracle was corrected without changing the API.

An intermediate live repeat reported one preserved open-thread reconnect failure, but its buffered assertion detail was lost when the subsequently stalled run was interrupted; its cause is unconfirmed. The test now waits for all five known sockets before taking a continuity snapshot and restarts the listener in finally, retaining both socket-ID equality assertions. The denied-send probe stalled after adding an unbounded BrowserResponse.json read; the exact pending await was not instrumented in that run. The error is now validated from the real pass-through APIResponse with a 10-second body bound, a 45-second subtest bound and safe stage-only diagnostics. No behavioral assertion was skipped or removed.

The guarded browser harness uses actual production Next.js, Socket.IO, PostgreSQL/PostGIS, supported Better Auth cookies and independent fictional sessions. It delays actual responses or interrupts a request, never invents private DTOs or bypasses authentication. Fixtures and 330 conversations use the authorized repository in a random disposable schema. Conditions, socket readiness and response completion drive assertions; no new arbitrary sleeps are used.

Verification sequencing is explicit: the HTTP fallback 20 and realtime browser 15 passed on the production build immediately before the final in-memory overlay-cache purge. That purge changes no server or visible UI behavior; it was followed by fresh full unit/focused/type/lint/build checks and the final live 36 repeat, which covers actual access loss, restoration, drafts, cursor ordering and both paging directions. Their earlier successful runs are not described as reruns on the final binary.

The final live run reached all 330 expected IDs forward, backward and after live promotion. Its active DOM window peaked at 300 rows with zero duplicates, contiguous oracle ordering and 0 px inbox-anchor drift. The metadata-only record is `dist/messaging-live-browser/corrective-pagination.json`. The preserved burst checks also passed: 10 messages first/all rendered at 546.829/546.837 ms and 25 at 962.247/962.684 ms; each used one history, one summary and one unread GET with no full-list GET. Nine messages across three conversations updated previews in 1,022.555 ms using three summaries and zero history/list GETs. These observed local times have no hard timing assertion or production-capacity meaning.

Four corrective fictional captures were visually reviewed under ignored `dist/messaging-live-browser/screenshots/`: `corrective-access-denied-desktop.png`, `corrective-read-only-desktop.png`, `corrective-read-only-390.png` and `corrective-paging-older-desktop.png`. They show cleared private selection, historically readable/editor-free states and preserved older-page draft/caret. Existing five-width and navbar cases remain part of the full live suite. No network trace or private response-body artifact is retained.

## 8. Pagination completeness and memory

Each fetched page is ordered by database timestamp precision plus UUID. Directional cursors retain query-range boundaries even if their source row was removed, archived or promoted; they are not simply recomputed from whichever visible rows remain. Appending/prepending evicts only the opposite contiguous edge at 300 records, updating that opposite boundary on actual eviction. An older-window refresh starts at its inclusive boundary and loads at most three requests of 100 rows, preserving position rather than resetting to the first page. Live updates are projected within the current range; a row moving outside it remains reachable by direction navigation, and its independent selected history remains usable.

Refresh cancels/fences pages from the previous window revision. Page completion projects its bounded snapshot, current state and response through newer read/removal/summary overlays before applying the bound, so either refresh/page completion order and concurrent live edge eviction retain a contiguous range. The active window remains at most 300; an active page keeps at most one additional bounded 300-row snapshot. Search/folder/account ownership guards prevent cross-scope results. The 330 browser artifact records counts/bounds/drift only; the 1,000-record layer verifies retention beyond the browser scenario.

## 9. Permission propagation across devices

The originating block/status transaction commits before PostgreSQL delivers the minimal event. Each realtime instance validates current read-authorized recipients using the shared policy and emits to its local trusted user rooms. Every connected tab/device for each affected application user independently fetches current capabilities through the existing provider/coordinator. A reconnect performs current-state reconciliation. A readable direct block/closed state is separate from supervised/restricted access loss; the latter clears private state and never revives an erased draft. No sensitive reason is disclosed and server checks continue to reject unauthorized sends even before the UI receives a signal.

## 10. Limits and query evidence

No production throughput or durable-delivery claim is made. PostgreSQL NOTIFY remains transient; this correction preserves current-state reconnect recovery, with broader durable missed-business-state work reserved for TS-RT-008. Memory/request concurrency and retry limits remain bounded. Multiple realtime instances are covered at the notification layer; multi-replica production transport routing remains the existing deployment constraint.

The new capability-recipient lookup executed in 0.397 ms and installed migration 010 affected-pair enumeration in 0.132 ms on the existing synthetic 1,000-member/10,000-conversation/100,000-message dataset. Both used intended indexes without executed sequential scans. Only aggregate sanitized plan/timing data is retained under ignored `dist/messaging-benchmark/results.json`. The real 1,000-conversation pagination fixture also measured older/newer projections at 45.14/13.20 ms SQL execution, using indexed message lookup without a full message scan and fetching only the requested bounded page plus one cursor row. These local plans are not production capacity guarantees; diagnostics retain only times/index/scan names, never SQL parameters or content.

Headless Edge's document-visibility limitation from TS-RT-007 remains explicit; no getter is overridden. The existing real modal-hidden read safety and unit visibility checks remain, and no production browser testing API is enabled. Actual mobile hardware, production load and live Railway deployment are not tested by these local fixtures.

## 11. Railway and environment

There are no environment-variable, dependency, lockfile, grant or hosted-resource changes. Preserve `.env` and normal databases. Retain the web migration pre-deploy step, apply additive 010 before the updated realtime binary and verify `/ready`. Use the existing one-replica topology, trusted origins, ticket flow and narrow credentials.

Final cleanup was verified after all browser fixtures closed. Both explicitly named disposable databases had zero fixture schemas, zero other connections and zero public application tables, excluding extension-owned objects. The exact task-owned `tutorseekers-rt007a-6cd521` container used `postgis/postgis:17-3.7`, automatic removal and only the loopback 64643 binding. It was stopped and its absence verified. There were no remaining listeners on 3000, 3001 or 64643. Final diff/37-file inventory checks passed; no normal database or environment file was reset or replaced.

## 12. Manual verification with separate profiles

Use the guarded fictional local account setup in [messaging.md](messaging.md#explicit-local-demonstration-accounts) and run `npm run dev:all` after normal pending migrations.

1. Sign Alex into one browser profile and Rowan into an independent profile. Open the same direct conversation.
2. Enter a multiline Alex draft and select some text. Have Rowan reply while Alex changes search/Unread. Verify automatic delivery, preserved draft/caret/selection and current filter membership.
3. Using an authorized local fixture, restrict the conversation while a selected request is delayed. Verify generic access-loss announcement, cleared history/draft/URL and continued server denial. Releasing an old successful response must not restore content.
4. Block Alex using the authorized local fixture. Verify readable history remains but editors become unavailable across both Alex devices. Unblock and verify editors/drafts return without sending. Close/reopen and verify the same distinction. A real forbidden send must reconcile without a retry.
5. Seed the dedicated large-inbox test fixture through the browser harness. Traverse older/newer pages, including equal timestamps, and verify all 330 records remain reachable with at most 300 rendered rows. Update an older conversation while open and confirm its history/draft/anchor remain stable.
6. Repeat guardian revocation with Jamie/Taylor: full supervised read loss must clear restricted history/drafts. Casey remains unauthorized. Disconnect/reconnect one profile and confirm current capabilities reconcile.

Run browser commands sequentially on reserved loopback ports with explicit disposable test database URLs. Never use normal `DATABASE_URL`, production credentials or live Railway data for these tests. Screenshots/artifacts contain fictional data and aggregate counters only, with no passwords, cookies, tickets, private response-body captures or traces.

## 13. Recommendation

Ready to proceed to the next TS-RT ticket: all 22 acceptance criteria have executed evidence, the comparable validation total is 803 passing tests (+60 against 743), separate HTTP fallback 20 and realtime browser 15 also pass, and final diff/resource cleanup is complete. Apply migration 010 through the documented release order before deploying the updated realtime binary. This is local implementation/verification readiness; no production deployment, production load test or durable-delivery guarantee is claimed.
