# TS-CHAT-012 — Persistent group unread counts and offline recovery

**Historical TS-CHAT-012 qualification:** the subsequent [TS-CHAT-012A corrective handover](ts-chat-012a-handover.md) records CHAT-R21/R22/R23 and their new evidence. Its rollout order supersedes the original deployment advice here: upgrade compatible realtime consumers **before enabling migration 029**, then update web. Older strict realtime parsers cannot consume 029's new membership event. Migration 028's original measurements and instructions below retain their historical scope.

Implementation and local qualification are complete on `feature/ts-chat-012-unread-message-counts`, based on reviewed main commit `a41c73d562240fbacd9e8c9438b3c8ce45669c6f`. All 20 required command families and eight relevant additional command families have successful recorded executions. The selected final suites contain 3,126 passing Node records, including 237 browser records, with zero failures/skips/cancellations. Earlier failed attempts remain explicitly documented below. Publication identity and the exact published head's GitHub Actions result are recorded with the pull request and delivery report; this is readiness for senior review, not a production-capacity claim.

## Architecture and durable state

PostgreSQL remains authoritative. The existing `chat_room_member.lastReadSequence`, history boundary, admission, membership generation and trigger-managed cursor semantics are reused. No recipient row is created when a group message is sent. No second cursor, authentication owner, socket, broker or persistent browser cache is added.

One set-based summary statement calculates exact counts across every currently readable joined room. Its requested room rows are independently capped at 100; directory filtering and pagination never restrict the global total. It scans the indexed unread tail rather than downloading history or subtracting sequences. Decimal strings and `BigInt` preserve precision throughout.

The separate joined-only `/chat-rooms/unread` list makes readable archived conversations discoverable to their existing members without widening the normal active directory's discovery policy. Twelve-room keyset pages reuse the authenticated encrypted directory cursor with a distinct purpose, account/session scope and a currently readable admission-bound anchor. Reading an anchor's final unread message does not invalidate the next page; removal, rejoining, renaming and changed read authority do. Current batched count grants gate the rendering of room titles and links.

Unread messages must be beyond the current cursor, at or beyond the applicable history floor, authored by another account, currently readable under the canonical room policy, and visible under bilateral blocking. The shared author predicate is used by history, cursor checks and unread calculations. The set-based room policy is checked against the canonical TypeScript decision in a real database policy matrix. Active, locked and archived reading follows existing policy; suspended, expired, unsupported, ineligible and inaccessible memberships do not contribute.

Existing members keep their saved cursor unchanged at deployment. Historical eligible messages beyond that cursor become unread. Deployment never silently marks existing conversations as read. Leaving and rejoining follow the existing admission/history trigger; stale admission or generation capabilities cannot advance the new membership.

## Read detection and explicit actions

The current room first loads a private authoritative unread anchor, then fetches a bounded forward history page at the first unread message. Existing opaque cursors retain older/newer pagination and the 200-message client window. A New messages divider and explicit navigation expose the unread boundary without fetching an entire backlog.

Automatic evidence requires current room authority, a rendered peer message, a visible and focused document, focus within the conversation, and actual intersection with both the conversation and browser viewport. Hidden or unfocused pages, outgoing sends, history responses, prefetch and mounting do not provide read evidence. Only the observed contiguous peer prefix is proposed; PostgreSQL independently rejects claims that skip any currently eligible unseen peer. Own and hidden messages cannot bridge an unseen incoming gap.

One active request and a fixed 500ms read coalescer bound writes. New observations do not reset the scheduled deadline. Navigation, focus/visibility loss, authentication loss, permission changes and membership replacement invalidate stale work. Browser unload is not required for correctness.

Mark all as read uses the server-issued encrypted snapshot capability for the last eligible incoming message at the agreed snapshot. The existing authenticated, session-bound room token format is reused with a separate purpose. The current admission, exact membership generation, restrictions and visibility are revalidated in the cursor transaction. Messages arriving after that boundary remain unread; another room and another account are unaffected.

Cursor writes share the original room SHARE/member UPDATE lock order, validate real accessible targets, and advance monotonically. Concurrent devices retain the highest committed valid position. Idempotent and older valid requests do not rewind it or produce redundant cursor invalidations.

A continuous role change may legitimately preserve an existing history context while changing the mutation generation. Own unread responses therefore renew the existing opaque context as `readContext` for exact-generation POSTs; old mutations remain rejected. Initial reads have three finite backoff retries. Each scheduler pass owns one request, and shared bounded operation promises complete on their own authoritative result, independently of later traffic. Explicit metadata loads cannot be starved by observed-write follow-ups; mark-all success belongs to that exact operation rather than an unrelated successful write.

## Realtime reconciliation and privacy

The existing authenticated Socket.IO connection carries `chat:unread-changed {version:1,reset:boolean}` privately to the affected account. No room, author, body, total, membership identity, read cursor or read time is transmitted. Own committed reads generate a private `chat.room.read_changed {userId}` internal event in the same transaction. Other participants never receive that account's read state.

Account retirement retains historical identity and ownership rows while detaching the deleted user. That deliberately destroys the old user-to-owner join, so targeting also recognises a retired account and sends one coalesced content-free reset to connected accounts. Current authoritative reads then remove inaccessible owned rooms. This rare security recovery is distinct from onboarding: an existing new account without a messaging identity does not broadcast to other accounts.

Committed message identifiers are captured before the ordinary room dispatcher coalesces room events. A blocked last author cannot erase an earlier visible change. A 40ms non-resetting coalescer retains at most 512 change keys and performs one metadata-only recipient query per bounded connected-account slice of 1,000. It sends one generic hint per eligible account in the batch. It neither subscribes accounts to full room streams nor writes per recipient. Security changes also target formerly affected members so cached counts can be withdrawn. Overflow, listener recovery and failed targeting use one bounded generic reset, with event-loop yields during larger audiences.

The global client retains one active request, one pending refresh bit, at most 100 requested room interests, one request deadline and one non-resetting 200ms refresh timer. Ordinary events preserve running work and coalesce a follow-up even during sustained traffic. Security resets immediately clear private state and fence older responses. Failures retain a last valid snapshot rather than manufacturing zero; three finite backoff retries are followed by environmental or integrity recovery.

Initial authentication, sign-in, refreshed pages, socket reconnection, listener recovery, online/focus/visible transitions and authenticated restoration obtain current PostgreSQL state. A visible authenticated page performs a jittered 60–70 second integrity reconciliation to recover a missed final signal on an apparently healthy connection. No historical Socket.IO replay is needed. Account/session scoping and confirmed authentication loss prevent cached state crossing identities. Multiple tabs/devices share the persisted cursor and private invalidations.

Browser summary requests also reuse the established expected-account/session HTTP headers. The server compares the pair with its freshly authenticated actor before accessing unread state. A changed cookie cannot return a different account's counts to a still-cached old client identity; these headers assert the expected owner and never grant authority.

Each existing realtime replica can receive PostgreSQL notifications and target its own connected accounts. Unread correctness comes from PostgreSQL and does not require process-local event replay. This does not remove the existing single-replica deployment restriction for shared occupancy/typing, Socket.IO routing and polling affinity; no distributed adapter or new infrastructure is introduced.

## Database, deployment and rollback

Migration `028_chat_room_unread_rate_limit.sql` only widens the existing rate-limit action check to include `unread-summary` and `unread-read`. It adds no table, cursor, message recipient record or index. Separate durable account budgets avoid consuming the existing history/send or private messaging allowances: 2,400 summary/metadata operations and 600 read operations per minute. Client coalescing remains the first control; several continuously active tabs fit these independent finite budgets.

The constraint change takes an ACCESS EXCLUSIVE table lock and validates the existing action values. Apply it in a short transaction using the existing migration process, an operational lock timeout and an appropriate low-traffic window. Existing room/sequence and membership indexes are reused; measured query plans are recorded with performance results. Deploy the additive migration, then the compatible realtime binary, then the web bundle. No environment variable, dependency, external service or production deployment is added by this task.

On binary rollback, retain the widened action constraint and all committed cursor/history values. Do not reset cursors, drop member data or rewrite prior migrations. An older web bundle does not display group badges; retained state remains valid. A compatible current web/realtime pair is required for prompt private read invalidations.

## Validation and performance evidence

Controlled benchmarks ran sequentially on 2026-12-19 using Node v24.10.0, Windows 10.0.19045 and an Intel Xeon W-2135 at 3.70GHz (12 logical CPUs, 68,376,317,952 host memory bytes). The task-owned loopback PostGIS container used PostgreSQL 17.12, two CPUs, 1GiB memory, 128MB shared buffers, 4MB work memory and JIT enabled. Real migrations and triggers remained enabled. Actual final fixture sizes were 1,006 accounts, 106 rooms, 2,296 memberships and 595,730 messages. The normal development database and existing containers were excluded.

The first implementation was correct but missed the primary performance target: its 100-sample 50-room, 10,000-message-per-room summary p95 was **731.707ms**. Its actual plan physically scanned even an empty `user_block` relation 500,000 times. This result remains preserved as a target miss in `unread-benchmark-v1.json`; exit 0 referred to correctness/cleanup, not a passing latency target.

The correction defines bilateral blocked identities once in the canonical helper and materializes the requesting identity and its blocked set once per summary/list statement. Owner and message-author checks reuse the same relation, retaining `NOT EXISTS` semantics for null candidates and duplicate bilateral edges. History and read checks share that definition. The actual PostgreSQL regression checks blocked/history parity and one physical block-table scan. No new index or schema optimization is required.

The same-hardware final benchmark (`unread-benchmark-v2.json`) uses five warm-ups and 100 measured primary/read samples. All correctness, latency-target and cleanup flags pass. Representative plans, SQL hashes, per-scenario samples and resource measurements are described in the [benchmark report](chat-room-unread-benchmark.md).

| Measurement | Final result | Target / interpretation |
| --- | ---: | --- |
| 50 rooms × 10,000 messages, summary median / p95 / p99 / maximum | 142.717 / 160.863 / 176.228 / 183.526ms | p95 <200ms, PASS |
| Same rooms, half the authors bilaterally blocked, p95 / maximum | 198.859 / 311.600ms | p95 <200ms; maximum retained explicitly |
| Individual read advancement median / p95 / p99 / maximum | 23.500 / 29.750 / 32.450 / 33.804ms | p95 <100ms, PASS |
| Concurrent sends and snapshot reads, 25 cycles | 0 incorrect counts | Real transactions and snapshot boundary checks |
| 100 sustained incoming messages over 2.518s, delivered during / after input | 92 / 8 | Post-cutoff delivery is reported separately |
| Sustained required update p95 / maximum / final delay | 492.878 / 523.483 / 353.994ms | No incorrect counts or lost final updates |
| Sustained summary requests / maximum active / queued follow-ups / timers | 11 / 1 / 1 / 1 | Finite coalescing, no quiet dependency |
| 1,000 reconnect signals | 1 reconciliation request | Duplicates do not multiply counts or requests |
| Repository summary statements per request including transaction/authority | 11 at every room count | One set count statement, no query per room |
| Peak benchmark Node RSS / maximum event-loop delay | 122,249,216 bytes / 29.852ms | Includes benchmark accounting |

Repository timings include their canonical database transaction and authority work. They exclude HTTP rate-limit/network/rendering overhead; actual authenticated browser delivery and reconnect timings are recorded separately below. Participant projections cover 10/50/100/250/500/1,000 accounts, joined-room projections cover 1/10/25/50/100 rooms, and the deepest room contains 100,105 messages. This is a controlled qualification, not a production-capacity claim.

Large logs, query plans, screenshots and generated output remain in ignored `dist/ts-chat-012` and the established browser artifact directories. `final-validation-audit.json` independently checks the latest successful result for all 28 command families and the three exact unread executions against the source ledger.

### Non-browser command results

All commands below are actual supported `npm run` scripts. Test totals are Node records, including parents/nested cases; the timings are command wall durations, separate from benchmark latency samples.

| Command | Final result | Seconds |
| --- | --- | ---: |
| `lint` | PASS | 30.286 |
| `chat:typecheck` | PASS | 12.314 |
| `chat:check:locale` | PASS, owned database locale | 0.813 |
| `chat:test` | 858/858 | 62.130 |
| `chat:test:db` | 389/389 | 139.436 |
| `realtime:typecheck` | PASS | 8.493 |
| `realtime:client:typecheck` | PASS | 9.421 |
| `realtime:test` | 727/727, includes R19/R20 | 60.790 |
| `messaging:typecheck` | PASS | 11.064 |
| `messaging:test` | 548/548 | 21.927 |
| `build` | PASS, network-enabled existing font fetch | 15.815 |
| `realtime:build` | PASS | 3.108 |
| `perf:typecheck` | PASS | 6.205 |
| `realtime:test:db` | 98/98 | 43.451 |
| `messaging:test:db` | 269/269 | 199.839 |
| `chat:benchmark:unread` | PASS, final v2 correctness/latency/cleanup targets | 375.709 |

The 727 realtime records include the unchanged continuous-refresh and mixed-activity scheduler regressions. No separate duplicate invocation is needed for R19/R20. The separate six unit/database suites total 2,889 passing records; adding the 237 final browser records gives 3,126 executed records, rather than a unique-test count. Full application verification also runs in GitHub Actions on the published PR head.

### Three consecutive final browser executions

The complete `npm run chat:test:unread` suite passed three consecutive times after the final production shutdown and test-observer corrections. Every run has 16 functional scenarios plus the parent test (17 Node records), zero failures/skips/cancellations, exit 0 and natural process termination. There are no automatic suite retries.

| Evidence label | Elapsed seconds | Passed records | Normal connected update | Maximum authenticated recovery | Final service teardown |
| --- | ---: | ---: | ---: | ---: | ---: |
| `unread-final10` | 66.812 | 17/17 | 212.148ms | 301.830ms | 3.93ms |
| `unread-final11` | 63.475 | 17/17 | 226.341ms | 270.367ms | 4.07ms |
| `unread-final12` | 64.095 | 17/17 | 234.099ms | 271.369ms | 5.25ms |

All observed normal updates are below the one-second target; all nine offline/service/listener recovery observations are below two seconds after availability is restored. These are three normal-update samples and nine recovery samples, not a percentile/capacity study. Each run observes seven authenticated desktop/mobile pages across independent contexts and same-cookie tabs. The JSON field named `browserContexts` records this observed-page count, rather than distinct BrowserContext objects. Its actual connection probe identifies opened transports and verifies a maximum of one physical authenticated connection per page. Maximum concurrent summary requests is one.

All three runs verify private messaging state unchanged, visible contiguous-prefix reads, a snapshot preserving newer messages, 65-message backlog navigation, native hidden/focus protection, bilateral blocks, archived-room pagination, logout/account switching and fresh-context durable recovery. Under deliberately held initial metadata responses, first rendering occurs during continuing 50-message input (15–16 messages accepted at first rendering); no quiet period is required. Three local read writes commit while a global summary is held without aborting it, then exactly one authoritative follow-up resolves the final count. Final12 also exercises one actual session HTTP 429 readiness recovery using the server's `Retry-After`.

After each final teardown, sockets/transports/subscriptions/source maps/expiry entries/room schedulers/listener connections/retry timers/dispatcher work are zero; the unread invalidator has no pending key, timer, active pass or recovery bit and is stopped. The exact restricted store reports pool total/idle/waiting all zero. Dedicated JSON evidence and screenshots are under `dist/ts-chat-012/<label>/screenshots/`; full command outputs and natural exits are recorded separately in `validation.json` and the corresponding log files.

### Existing browser regression results

| Command (`npm run …`) | Final passed records | Seconds |
| --- | ---: | ---: |
| `chat:test:directory` | 23/23 | 103.894 |
| `chat:test:membership` | 11/11 | 45.076 |
| `chat:test:messages` | 9/9 | 35.101 |
| `chat:test:live` | 12/12 | 64.997 |
| `chat:test:reliability` | 1/1 aggregate | 145.433 |
| `chat:test:occupancy` | 8/8 | 56.696 |
| `chat:test:typing` | 12/12 | 105.762 |
| `messaging:test:browser` | 20/20 | 87.154 |
| `messaging:test:typing` | 19/19 | 502.074 |
| `messaging:test:live` | 54/54 | 513.243 |
| `realtime:test:browser` | 17/17 | 53.702 |

These eleven final regression executions plus the three unread executions total **237 passing Node records**, zero failures/skips/cancellations, with natural exit 0. They include parent/nested records and repeated coverage, rather than 237 unique product scenarios. Existing fixed private browser artifact directories were preserved before execution and fresh results were snapshotted under this task's ignored evidence directory.

Benchmarks and all three qualifying unread browser executions ran in isolation. A coordination race briefly overlapped the final realtime database check with the corrected legacy messages run and 6.6 seconds of live-suite startup; those functional checks passed, and their elapsed times are not performance claims. Subsequent resource-intensive suites remained sequential.

### Development failures retained

The validation ledger records developmental lint/type integration errors, the initial synthetic private realtime fixture's unexpected group recovery hint (corrected by requiring room capability), and the old directory unit test's four-link expectation (updated to assert the new fifth link and its exact destination). A restricted web build could not download the existing Google Fonts; the same required build passed with network access.

Unread browser development found incorrect fixture assumptions about invisible text, native hidden-page behavior, archived composer absence, navigation route teardown, historical WebSocket objects and changing transport identifiers. The final probe observes actual stable Engine.IO connections and requires positive identification, rather than accepting an unknown zero. Functional/privacy assertions remain enabled.

The first two full qualification attempts passed 17/17 each. `unread-final3` then failed after archive pagination when an actual BetterAuth session HTTP 429 left the newly loaded desktop header signed out; the dashboard itself was server-authenticated. Its result is 13 passing and two failed Node records, natural exit 1. The readiness correction observes the real session response and honors its actual `Retry-After` before scenario work. `unread-final4` exposed that correction's desktop-only Sign Out expectation on mobile: six passing and two failed records, natural exit 1. Readiness now recognizes the visible authenticated mobile account-menu button as well. Both failure logs and cleanup evidence are retained. The three required consecutive executions restart after this correction; earlier passes do not satisfy that final sequence. No authentication limiter, unread result, privacy assertion or product behavior is bypassed.

`unread-final5` passed all 17 records. `unread-final6` then caught a test observer's asynchronous `request.headerValue()` RPC resolving after its temporary tab had closed (seven passing, two failed records; natural exit 1). The observer now takes the synchronous request header snapshot; its remaining handlers were reviewed for ownership after page closure. The error is corrected at its source, without ignoring rejections. The required uninterrupted three-run sequence starts again after this final fixture correction.

Existing message/live browser runs also exposed historical latest-page assumptions. The first messages run passed seven of nine records; its tutor had correctly opened at peer sequence 2, leaving own sequence 1 behind the real Load older control. The corrected test deliberately loads that page before retaining its exact two-ID/order/ownership/time assertions; its rerun passes 9/9. The first live run passed ten of twelve records: both missed messages were delivered automatically, but its final whole-history check omitted the same earlier own-message prefix. Only that scenario now traverses the older control after verifying both incoming messages, preserving the common ordering and performance helpers. Its rerun passes 12/12, including all 3/10/25/50-connection workloads. Dedicated unread navigation remains independently covered by the three final executions.

The first occupancy run passed four of six records before its whole-history panel setup encountered the same first-unread boundary. That fixture now loads and verifies all 16 existing IDs before taking panel measurement baselines. The unchanged six-width no-history-request, draft, focus, scroll and final 17-ID/send-order assertions then pass; the complete rerun passes 8/8. These explicit historical-page traversals are test setup, rather than automatic catch-up or product read advancement.

The first full private messaging SQL command recorded 269 records: 260 passed and nine failed, with no skips. Two fixtures had not incorporated the new protocol lane. Reply-permission diffs explicitly showed exact content-free `chat:unread-changed {version:1,reset:true}` packets mixed into its private-event array; early failed cleanup assertions also cascaded into later subcases. The live-state fixture's old barrier omitted the new 40ms invalidator and observed one extra packet after its snapshot, without recording its original event name. Both barriers now drain the actual unread scheduler before their existing socket ping. Live-state retains both full all-event post-revocation count assertions, adding sanitized event-name/key diagnostics. Reply permissions separately retain and strictly validate only the new exact group protocol, preserve every prior private-event assertion, and add positive/negative group-recipient checks for each operation, including unaffected accounts, no-ops, rollback and uncommitted changes. Focused two-file validation passes 18/18 in 7.560s, zero failures/skips/cancellations, natural exit 0. No product behavior or private packet suppression was changed. The full command then passes **269/269** in 199.839s, zero failures/skips/cancellations, natural exit 0.

### Realtime shutdown correction

`unread-final7` and `unread-final8` each passed 17/17. `unread-final9` then failed the actual service restart at the unchanged five-second shutdown deadline: 5,016.35ms, five passing and two failed Node records. Post-deadline diagnostics showed zero Socket.IO clients and drained room/listener work, but did not identify which raw TCP/background resource had held closure. This failed attempt is retained and does not qualify the three-run requirement.

A deterministic real-socket reproduction independently confirmed an uncovered shutdown defect: an accepted browser TCP preconnect with zero Engine.IO clients and no HTTP bytes exceeded the unchanged one-second regression deadline. Socket.IO awaits namespace adapters before closing its HTTP listener; a one-shot idle sweep does not cover incomplete headers or late accepted connections. A separate Node diagnostic also confirmed that a keepalive connection carrying partial second headers can remain open after a completed first response.

The service now tracks currently unfinished admitted HTTP responses per socket in a weak map. Request tracking is installed ahead of Socket.IO's wrapper, and finish/close releases each response exactly once. Shutdown retires sockets with no response to finish, closes them when their final response completes, and rejects late TCP accepts immediately. Active complete HTTP requests preserve the existing graceful deadline and error semantics; upgraded transports retain their prior explicit cleanup. No deadline is increased. The tracking adds constant work per HTTP request and no database, typing-frame or connection fan-out work.

Four permanent regressions cover zero-byte preconnects, partial first headers, keepalive reuse with partial second headers, and accepts during a held adapter close. Focused shutdown/listener/email/server validation passes 22/22, including the unchanged stalled complete-response deadline rejection and cleanup-failure handling. The old red zero-byte reproduction is distinct from the later passing keepalive diagnostic whose filename contains `baseline`; that filename is not red evidence. Shared browser shutdown diagnostics now include the exact instance's unread scheduler and safe pool counts. The final three full browser executions restart after this production correction; SQL/controller performance evidence is unaffected.

## Review findings and limits

Review covered the complete branch diff, policy/history parity, hidden author metadata, stale admissions, concurrent cursor/send locks, skipped visible prefixes, account-cookie changes, old responses, finite scheduler passes, fixed timers, same-browser tabs, independent devices, source identity and cleanup. Corrections found during implementation include first-unread pagination preservation, operation-specific mark-all completion, initial metadata retry/progress, priority for explicit metadata reads, ordinary global invalidation preserving running work, expected account/session headers, and retired-owner withdrawal targeting. Previous CHAT-R11 through CHAT-R20 production typing/occupancy implementations remain unchanged; their permanent regressions remain enabled.

Exact counts still require inspecting the eligible unread tail. Much larger unread backlogs, dense relationship graphs, many active accounts or multiple tabs require representative production profiling and capacity planning. The local blocked workload's p95 is close to its target and its maximum exceeds 300ms; no maximum-latency guarantee is claimed. The benchmark is not a 100,000-account concurrency test.

Transient notifications carry no durable replay history. Reconnect/foreground reconciliation and the visible-page 60–70 second integrity check restore authoritative state. During a temporary request failure the previous valid snapshot may remain stale; an authoritative security reset clears it immediately. Automatic read progress requires IntersectionObserver and current viewport/focus evidence; explicit unread navigation and mark-all remain available when that evidence is unavailable.

Browser validation directly restarts the realtime service and PostgreSQL listener and restores fresh authenticated browser contexts. Web-process restart durability follows the stateless repository path and persisted cursor; a separate web-process kill/restart latency experiment is not claimed. The ignored local `.next` artifact is built for the disposable browser realtime origin `http://127.0.0.1:64912`. Rebuild with the intended existing `NEXT_PUBLIC_REALTIME_URL` before using that artifact for normal local operation or deployment; `.env` is unchanged.

Read state is private account metadata. This feature adds no group read receipts, per-participant seen status, push/email notifications, new external infrastructure, dependency upgrade or production deployment. Apply migration 028 and deploy a compatible web/realtime pair as described above; preserve the existing occupancy/typing replica restrictions.

## Resource cleanup and delivery boundaries

After all database/browser work, independent PostgreSQL catalog checks found zero fixture schemas, zero restricted test principals and zero other connections in each of the three disposable databases. Extension namespaces such as PostGIS topology are identified through extension catalog ownership and are not fixture schemas. Both reserved loopback ports, 64911 and 64912, were independently rebound and released successfully. Every final browser command exited naturally with code 0; direct service diagnostics and the final catalog checks complement those exits.

The task-owned container `tutorseekers-chat012-unread` was verified by its exact full container ID and `codex.task=ts-chat-012` label, stopped and removed with its anonymous volume. Its ignored credential JSON was removed. All four pre-existing containers retained their original IDs and remained running; the user's normal development database and Next.js service were not stopped or reset. Sanitized evidence is in `cleanup-database-ports.json` and `cleanup-containers.json`. Generated logs/plans/screenshots stay ignored and are excluded from the commit.

Review and delivery use the existing feature branch, a normal push and one new PR targeting main. This ticket does not merge main, delete the branch or deploy production. Retain migration 028 and all durable membership cursors on a binary rollback, and use the intended existing public realtime URL when building a normal deployment bundle.
