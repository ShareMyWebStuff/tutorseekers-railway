# TS-RT-008 durable missed-message recovery and synchronisation

Completed local verification: 15 December 2026. Implementation, migrations, tests, benchmark and documentation are complete. Changes remain local and uncommitted; no GitHub push or Railway deployment was performed.

## 1. Executive summary

Migration 012 adds a content-free recipient journal and commit-ordered recovery positions. The existing authenticated provider captures a boundary before its initial snapshots, applies bounded recovery pages through existing private HTTP views, and checks for silently lost invalidations every 60–90 seconds while visible and online. The existing Socket.IO connection remains the normal delivery path. No additional service, broker, dependency, persistent browser storage or automatic message resend is introduced.

## 2. Existing recovery limitations

The unchanged branch was `main` at `4378f50`. Existing reconnect handlers refreshed unread totals and selected views, but transient PostgreSQL notifications had no durable replay position. A lost lone notification could leave a healthy connected Dashboard stale indefinitely. Existing per-conversation sequences detected some history gaps after another event; they could not detect an event for an unselected conversation that never arrived. An initial snapshot followed by a later captured head would also permit a missed-change window.

Before implementation, all 941 existing checks passed: 692 standard, 128 messaging database, 30 realtime database, 17 realtime browser, 20 HTTP workflow browser and 54 live messaging browser checks. Browser runs used the unchanged production build `CSe_KvgOgVgs-W9TPXaVM` and actual installed Edge 159.0.4402.55. A focused silent-loss RED then reproduced the missing behaviour: one real committed message and exactly one suppressed notification left Dashboard stale for 115146.848ms. The tab remained visible/online with the same socket, zero new WebSockets, zero private signals, zero sync requests, zero navigation/manual refresh and zero lifecycle events. The expected convergence assertion failed; no fixture or authentication error occurred. Cleanup independently found zero fixture schemas/connections/listeners. Aggregate evidence is retained in `dist/ts-rt-008/silent-loss-baseline-red-evidence.json`.

## 3. Selected architecture and rationale

Keep PostgreSQL as the source of truth and Socket.IO as the fast invalidation path. A journal entry means an existing private view may need reconciliation; it does not contain the view or grant permission. Per-recipient row counters avoid a global write lock and the commit-order problem of allocating a sequence before a transaction commits. The API returns bounded invalidations and encrypted candidate cursors. One in-memory recovery controller belongs to the existing authenticated global unread/provider lifecycle, including Dashboard-only sessions.

```mermaid
sequenceDiagram
    participant Writer as Existing web repository
    participant DB as PostgreSQL
    participant RT as Existing realtime process
    participant Tab as Authenticated tab
    Writer->>DB: BEGIN; save message
    DB->>DB: Lock recipient heads; increment; journal
    Writer->>DB: Existing minimal NOTIFY; COMMIT
    DB-->>RT: Committed notification
    RT-->>Tab: Existing private invalidation
    Tab->>Writer: Authorised message/summary request
    Writer-->>Tab: Current permitted view
```

## 4. Database schema changes

Only `db/migrations/012_messaging_durable_recovery.sql` changes the database. Previous migrations remain unchanged. `messaging_sync_state` has a user primary/FK key, a nonnegative bigint `version`, and `retainedThrough` constrained between zero and version. Lazy absent state means version zero. `messaging_sync_change` has recipient/version primary key, conversation/workspace kind, optional UUID and timestamp. Its only cascading FK is the recipient state; there is deliberately no conversation FK that could silently remove individual replay positions. The expiry index begins with timestamp. No body, draft, subject, email, name, token or credentials are stored.

The migration also adds the independent `sync` API rate action and business-table triggers. Message creation and actual owner read/archive changes can be scoped; eligibility, capability, guardian, block, participant status and account changes are generic workspace invalidations. Same-value watched updates and generation-only participant updates do not append redundant entries. Ownership guards from006/011 continue rejecting unsupported identity reassignment/unlink and immutable participant changes.

## 5. Transactional consistency explanation

The append function deduplicates existing recipients, materialises missing heads in user-key order, and locks target heads in the same order. It increments the counters and writes journal records inside the business transaction; rollback removes both effects. A lock remains held until commit. There is no independent publication transaction, database sequence cursor, timestamp cursor, global counter or global advisory lock.

For one append, deterministic recipient order limits lock inversions. Arbitrary multi-statement business transactions may already hold other locks or append different overlapping recipient sets; deadlocks remain possible. Existing repository transactions retry PostgreSQL 40P01/40001 twice. A deadlock victim rolls back its business state and metadata together, so a failed attempt cannot silently create a committed lost position. Direct SQL callers must use normal transaction retry discipline.

## 6. Cursor correctness under concurrent transactions

If transaction A increments a user's head and waits before commit, transaction B targeting that user waits on the same row. B cannot publish a later committed position before A finishes. A rollback leaves no committed change; A commit becomes visible before B can increment. Unrelated recipient sets use different rows. Each API page holds a SHARE lock on its recipient head, stabilising the version/floor and preventing cleanup from deleting its page mid-read.

Cursors use AES-256-GCM with a key derived from the existing web authentication secret and a versioned context. Encrypted contents include bigint decimal positions, a nullable fixed upper boundary, a user/session HMAC and a nullable policy recheck deadline, never raw user/session IDs. Nonces are random; any tampering, identity mismatch, secret rotation, unknown format, position ahead of head, retired prefix or missing raw version requires a safe full snapshot. Tokens are sent in `X-Messaging-Sync-Cursor`, never URLs, logs or browser persistence. A cursor is only a checkpoint; each page rechecks the current session and canonical read policy.

Automatic ban expiry is a clock-only permission transition, so a journal increment alone cannot detect restoration after a previous ban entry was acknowledged. Full/nonempty pages compute the earliest finite future ban expiry among the actor's indexed active memberships, including currently inaccessible conversations. The encrypted deadline is compared with PostgreSQL time on the next integrity request; when due it requires a fresh pre-snapshot boundary. Empty pages before that deadline carry it without rerunning the membership query. Infinite/permanent bans have no expiry deadline. This timestamp schedules policy revalidation; bigint journal positions alone determine replay ordering.

## 7. Initial synchronisation strategy

The first sync captures boundary B0 before initial unread, inbox or history HTTP snapshots are enabled. The controller then awaits the applicable initial consumers and reads changes after B0 before declaring the cycle complete. A change committed during those snapshots remains after B0. A workspace joining after Dashboard has advanced the global cursor must complete its own current snapshot; consumer revision guards prevent a failed joining snapshot from being acknowledged away.

## 8. Incremental recovery strategy

`GET /api/messaging/sync?limit=100` defaults to 100 raw positions and allows at most200. Only `limit` is accepted in the query; the cursor uses the private header. The first incremental page fixes an upper bound; continuation pages finish that finite range, and a following cycle picks up later commits. The primary-key range query fetches at most limit+1 rows and verifies every processed bigint version is contiguous. A set-based canonical policy query filters distinct conversation UUIDs without per-row authorization requests. A denied or generic entry produces only a generic invalidation.

The client retains a candidate page until unread and mounted workspace application succeeds. Failed application keeps its previously acknowledged cursor. At most three pages run per work turn before yielding to the existing minimum start spacing. Live notifications continue through existing view invalidation and do not each call sync. A normal unchanged page makes no count/list/history requests.

The optional recovery observer emits only phase, page/change/duplicate counts, `hasMore`/full flags, retry number and work-turn duration. `duplicates` counts repeated invalidation targets within a page, not duplicate journal commits or a network exactly-once guarantee; a generic workspace target does not reveal its conversation cardinality. `hasMore` means another bounded page exists, not total backlog size. Development follows the existing console diagnostic convention; production observers can be injected without a public endpoint/global. Detected history gaps emit a value-free sequence-gap phase. Server structured fallback decisions distinguish invalid/expired cursors, journal gaps and policy deadlines, while realtime logs aggregate cleanup totals/duration/budget/failures. None logs private IDs, cursor values, bodies or drafts, and observer failures cannot own recovery.

```mermaid
sequenceDiagram
    participant Tab as Existing authenticated provider
    participant API as Web sync API
    participant DB as PostgreSQL
    Tab--xAPI: Network unavailable
    DB->>DB: Commit business changes and recipient positions
    Tab->>Tab: Reconnect / online / visible recovery trigger
    Tab->>API: Sync from last acknowledged private cursor
    API->>DB: Validate session, lock head, read bounded page
    DB-->>API: Current authorised invalidations
    API-->>Tab: Candidate cursor and continuation flag
    Tab->>API: Reconcile current private views independently
    API-->>Tab: Authoritative permitted state
    Tab->>Tab: Acknowledge only successfully applied work
```

## 9. Full reconciliation fallback

A retired, malformed or foreign-session token produces `requiresFullSync=true`, no scoped changes and a fresh boundary captured before the fallback snapshot. The client reconciles existing bounded unread/inbox/history views and retained draft generations, then requests changes after that boundary. It does not download an entire history or every conversation. Existing bidirectional pagination keeps older and newer records reachable beyond the 300-row memory limits. Older-message readers retain their anchor and explicit newer-message action; unseen data cannot automatically advance a read position.

```mermaid
sequenceDiagram
    participant Tab
    participant API as Sync and private view APIs
    participant DB
    Tab->>API: Old cursor
    API->>DB: Check retained floor
    DB-->>API: Cursor position retired
    API-->>Tab: Full required; fresh pre-snapshot boundary
    Tab->>API: Bounded authorised snapshots
    API-->>Tab: Current unread and mounted views
    Tab->>API: Changes since fresh boundary
    API-->>Tab: Changes committed during snapshots
    Tab->>Tab: Apply and acknowledge
```

## 10. Silent missed-event detection

An independent jittered integrity deadline is 60–90 seconds while visible and online. Ordinary message traffic does not reset that deadline. No hidden/offline integrity request is scheduled. Reconnect, native online/visibility/pageshow/focus, generic listener/overflow invalidations, gaps and manual refresh can request earlier repair. Under healthy operation a silently missed event is detected within 90 seconds plus request/application scheduling; browser suspension, service failures, rate limits and contention extend that time. This is not a wall-clock guarantee for sleeping devices. Focused first-build GREEN on `KxRdC6brFcqd9Gs4q7E2W` repaired the intentionally lost message in 69678.693ms with two bounded sync requests, maximum one active request, the same socket and zero other business/lifecycle/manual triggers (one passing test, 82.929s total). Its separate aggregate evidence and clean resource checks are retained under `dist/ts-rt-008/silent-loss-first-green*`; the final three complete repetitions passed as recorded in section 21.

## 11. Authentication and authorisation boundaries

The API uses the existing server-established Better Auth actor, uncached current session checks, account restrictions, expected-user/session headers, cross-site rejection and generic no-store errors. A caller cannot select another user's journal or inject a user ID through a cursor. Missing/ineligible messaging profiles can obtain a generic boundary so the existing safe unavailable view still loads. Each page applies `conversationAccessSql`, shared with established HTTP authorization, before disclosing a scoped ID. Bodies remain in existing independently authorised endpoints.

The client controller is scoped to user/session/tab lifecycle and aborts on logout or account changes. Old work cannot hydrate a new account. A held/failed sync request must not hold selected access validation; independent conversation and draft coordinator lanes remain in place. No diagnostics contain body, draft, participant identity, conversation UUID or cursor.

## 12. Guardian and safeguarding behaviour

Guardian relationship, supervised block, participant/profile/account restrictions and delete changes append generic invalidations in the same supported SQL transaction. Current policy excludes restricted conversation identifiers and content even when a stale checkpoint was previously valid. Existing durable read-access generations permanently invalidate drafts after a revoke/restore cycle. Authorized connectivity interruptions retain memory drafts; recovery never automatically submits one.

```mermaid
sequenceDiagram
    participant Admin as Supported permission writer
    participant DB
    participant Tab
    participant API as Existing private APIs
    Admin->>DB: Revoke guardian/participant access
    DB->>DB: Advance read-access generation and generic journal
    DB-->>Tab: Best-effort access invalidation
    Tab->>Tab: Independently protect selected private UI
    Tab->>API: Sync and fresh access/draft checks
    API->>DB: Current authorization
    DB-->>API: Access denied or changed generation
    API-->>Tab: Generic invalidation / safe denial
    Tab->>Tab: Clear revoked content, obsolete draft and URL
```

## 13. Recovery retention and cleanup

Retention targets seven days, with a transactional hard cap of 10,000 rows per user. Either cleanup path deletes only an oldest-version prefix and atomically advances `retainedThrough`. Cleanup first finds a bounded expiry-index candidate set, then locks at most20 user heads in sorted order with `SKIP LOCKED`, before locking/deleting journal rows. Each call deletes at most1,000 rows. Timestamp skew can conservatively retire a larger prefix; it cannot conceal a missing range from an older cursor.

The existing realtime process runs at most eight sequential batches every 15 seconds, yields between batches, breaks on a zero-removal batch and checks shutdown between queries. A short nonzero result may reflect the 20-head fairness limit, so it continues within the fixed eight-batch budget. It reuses the existing pool, query deadlines and global shutdown bound. The arithmetic ceiling is 32000 rows/minute before overhead for dense batches, not measured production throughput; sparse-user work may be bounded by160 heads/pass before lock contention. Repeated failures or sustained budget use require operational review; active writers still enforce the cap. No business data is removed. Account deletion cascades only that deleted user's metadata.

## 14. Retry and request concurrency behaviour

Recovery has a single in-flight owner, the existing 12-second HTTP deadline, one initial attempt plus at most three retries and jittered exponential delays. `Retry-After` deadlines remain authoritative. Exhaustion leaves the safe unacknowledged position available for a later integrity, lifecycle or manual trigger. It never retries a forbidden send. Continuation and duplicate invalidations coalesce into bounded work. The inbox, unread, selected browse and draft-access owners retain their own single-flight and authorization barriers; a hanging request in another lane cannot indefinitely delay selected checks. A scoped polite status appears after 1.2 seconds of prolonged work; initial sync failure exposes an enabled **Retry message update** control even while initial inbox/history loading is gated.

## 15. Multiple-device behaviour

Every device/session/tab independently captures and acknowledges its own in-memory cursor. Journal retention is independent of acknowledgements; one device cannot retire changes needed by another. Sending, reading and personal archive changes include the appropriate owner across devices, while current permissions remain authoritative. Reload obtains a fresh pre-snapshot boundary and current bounded views; no checkpoint or draft is restored from local storage.

## 16. Performance measurements

The controlled local benchmark passed in 273.324s using 1000 members, 10000 conversations and 100000 initial messages, with exactly 1000 conversations belonging to one member. All constraints and triggers remained enabled. Setup under 011 took 248.382s and populated 012 migration took 12.776ms. After 1000 real missed message commits, the fixed upper boundary replayed in ten 100-position pages in 336.844ms; a message committed during replay appeared in the next cycle.

Three actual in-process HTTP handler samples were 35.701/29.323/27.253ms, each with 21 SQL commands including authentication, rate and transaction controls. Factory-only samples were 21.268/18.958/26.177ms. Eight simultaneous supplied server requests finished in 102.093ms; this is not a browser concurrency measurement. Actual PostgreSQL plans measured head 0.057ms, journal page 0.075ms, current-ID authorization 0.648ms, policy deadline 0.440ms and cleanup selector 0.813ms. Head/journal/membership paths used their indexes; the deadline plan examined the fixture's 1000-user table, not stored message bodies.

Authorised 011 writes measured 19.893/20.578/19.722ms per message; 012 measured 19.650/20.523/19.154ms. This small local difference is noise, not evidence of a speedup or a production slowdown bound. Cleanup removed 3084 metadata rows in 53 bounded calls/669.335ms, with at most 1000 per call, while preserving all 101061 actual messages. Fixture cleanup independently found no remaining schema/connections/app ports. See the [complete benchmark method and measured/estimated limits](messaging-recovery-benchmark.md), including raw safe artifact `dist/messaging-recovery-benchmark/results.json`. Timed SQL and ordinary future-deadline paths are unchanged by the subsequent conservative deadline-race guard; that guard has separate real-PG correctness coverage.

## 17. Estimated database storage overhead

The benchmark measured1000 heads occupying344064 allocated relation bytes and 3084 journal rows occupying983040 bytes, including their indexes (about319 allocated bytes per retained journal row in this small fixture). Average journal tuple size was106.697 bytes before index/page/MVCC overhead. Allocated bytes per row are workload-specific and can change with vacuum, reuse and larger relation packing.

For the explicit estimate of 1000 active members receiving 100 journal positions/day, seven days would retain 700000 entries before the cap: approximately 223MB using this fixture's allocated ratio, plus heads and any additional churn/bloat. That is a workload projection, not a registered-user forecast or reserved storage requirement. The hard cap is 10000 rows per user, not a global database byte cap. Seven-day retention is an age target subject to scheduled maintenance; the count cap applies on every append. Normal PostgreSQL vacuum/reuse remains necessary after logical deletion.

## 18. Expected background request volume

For one continuously visible online tab, the integrity interval yields 0.667–1 sync requests/minute before retries; no-change pages request no downstream state. At 1000 simultaneously active tabs that is an estimated 11.1–16.7 sync requests/second; at 10000 tabs111–166.7/second. Registered users are not active tabs, and devices can multiply the active-tab count. Initial loading, reconnects, actual backlog pages and retries add requests. These are arithmetic estimates, not measured sustainable API or PostgreSQL capacity. Hidden/offline tabs do not contribute scheduled integrity traffic. The existing deployment remains one realtime replica.

## 19. Files created and modified

New implementation files:

- `db/migrations/012_messaging_durable_recovery.sql`
- `shared/messaging-sync.ts`
- `src/app/api/messaging/sync/route.ts`
- `src/lib/messaging/recovery.ts`, `sync-cursor.ts`
- `src/lib/messaging/client/messaging-recovery-controller.ts`, `request-ownership.ts`
- `src/components/messaging/recovery-bindings.tsx`
- `realtime/src/auth/messaging-sync-cleanup.ts`

Modified runtime files are `src/lib/messaging/api.ts`, `service.ts`, `views.ts`; client `api.ts`, `messaging-realtime-controller.ts`, `unread-count-controller.ts`; hooks `use-conversation.ts`, `use-conversations.ts`, `use-messaging-realtime.ts`; components `unread-count-bindings.tsx`, `unread-count-provider.tsx`; `src/app/messages/messages-workspace.tsx`; and realtime `auth/store.ts`, `database.ts`, `server.ts`.

New verification files are `tests/messaging-sync-api.test.ts`, `messaging-recovery-client.test.ts`, `messaging-recovery-controller.test.ts`, `messaging-recovery-provider.test.ts`, `realtime-sync-cleanup.test.ts`; `tests/integration/messaging-sync-journal.test.ts`; browser `messaging-browser-fixture.ts`, `messaging-recovery-browser.test.ts`; and `benchmarks/messaging-recovery.ts`. Existing browser live assertions initially moved to shared helpers verbatim (260 assert calls retained); the existing realtime browser fixture additionally applies012. Existing messaging/realtime API, coordinator, unread/provider and upgrade/least-privilege integration fixtures were extended without removing their prior assertions.

Tooling/documentation changes are `package.json`, `tsconfig.messaging.json`, `README.md`, `docs/messaging.md`, `docs/realtime.md`, `docs/realtime-benchmark.md`, the new `docs/messaging-recovery-benchmark.md` and this report. Previous SQL migrations, dependencies, lockfile and deployment configuration remain unchanged. Final file inventory was checked against the working diff.

Existing modified verification files are `tests/messaging-api-guards.test.ts`, `messaging-realtime-controller.test.ts`, `messaging-unread-auth.test.ts`, `messaging-unread-provider.test.ts`; `tests/integration/messaging-draft-access.test.ts`, `messaging-reply-permissions.test.ts`, `realtime-auth.test.ts`, `realtime-notifications.test.ts`; and browser `messaging-live-browser.test.ts`, `realtime-browser.test.ts`.

`tests/browser/messaging-authority-gate.ts` supplies one status-aware actual-response route for the existing delayed-success/denial proof, because the refreshed recovery flow now uses selected summaries rather than an unconditional detail request.

`tests/browser/messaging-recovery-observer.ts` shares passive response/checkpoint observation and explicit setup completion barriers between the recovery suite and affected legacy fixtures. Cursor values remain only in Node harness memory for linkage assertions, never diagnostics or browser globals.

The initial helper extraction retained all 260 original assert calls verbatim. Later setup adaptations preserve the denial, ordering, reachability, private-DOM, draft, URL and caret checks. One manual-refresh request-count expectation intentionally changes from5 total to 6: the four ordinary exhausted attempts remain exact, and the explicit manual action must perform exactly two independently observed authority passes before its empty tail. This is a documented recovery behavior change, not a claim that every final assertion's text remains identical.

## 20. Acceptance criteria checklist

All 30 acceptance criteria passed the collected verification below. The final browser suites used the same production build, including three consecutive complete recovery passes.

| Criterion | Status | Behaviour | Supporting regression/evidence |
| --- | --- | --- | --- |
| AC-001 | Pass | Reconnect recovers missed authorised messages | Recovery browser A/J; real journal pagination |
| AC-002 | Pass | Realtime restart preserves committed changes | Recovery browser C; unchanged transport suite |
| AC-003 | Pass | Listener interruption preserves committed changes | Recovery browser D; real notification interruption suite |
| AC-004 | Pass | Silent lone notification loss is detected | Old RED115.147s stale; final silent loss 70.402/57.954/61.765s, no other triggers |
| AC-005 | Pass | Chronological unique recovered messages | Recovery A/B/F; bigint contiguous merge tests |
| AC-006 | Pass | Safe sequence-gap handling | Recovery B/F; existing history boundary/window regressions |
| AC-007 | Pass | Authoritative unread convergence | Recovery G/P; actual PostgreSQL count comparisons |
| AC-008 | Pass | Another device's read position recovers | Recovery G; personal journal read integration |
| AC-009 | Pass | Archive/restore folder recovery | Missed metadata browser case; personal archive journal tests |
| AC-010 | Pass | Reply capability recovery | Missed block/closure browser case; existing capability tests |
| AC-011 | Pass | Current guardian/participant access | Recovery H; canonical-policy redaction and real SQL restrictions |
| AC-012 | Pass | Obsolete drafts remain erased after restore | Recovery I; durable generation integration and retained draft tests |
| AC-013 | Pass | Authorised draft survives ordinary outage | Recovery A/J/L; existing live draft regressions |
| AC-014 | Pass | Appropriate focus, caret and scroll | Recovery A/J/K; existing live selection/scroll assertions |
| AC-015 | Pass | Older reader anchor retained | Recovery K; bounded history React/provider cases |
| AC-016 | Pass | Unseen recovery does not mark read | Recovery B/K; benchmark persisted read-position comparison |
| AC-017 | Pass | Independent device recovery state | Recovery G; independent cursor database test |
| AC-018 | Pass | Account changes cancel old work | Recovery N; actual-provider account fences and standard auth suites |
| AC-019 | Pass | Expired cursor safely reconciles | Recovery L; actual cleanup/floor and full-fallback tests |
| AC-020 | Pass | Concurrent commits cannot hide positions | Real backend blocking proof, rollback and opposite-recipient-order tests |
| AC-021 | Pass | Atomic business and recovery state | Real write rollback tests; journal triggers in business transaction |
| AC-022 | Pass | Bounded large histories/inboxes | Recovery B, existing 330-row live paging; 1000-conversation benchmark |
| AC-023 | Pass | Finite rate/outage retries | Recovery M429/503/hang/interruption; deterministic controller/client tests |
| AC-024 | Pass | Independent access checks | Recovery M429/hanging; held-sync/draft/list/history React regressions |
| AC-025 | Pass | Failed page never acknowledges forward | Held/failed consumer controller and actual-provider barrier tests |
| AC-026 | Pass | Commits during recovery remain reachable | Recovery fixed-upper case; actual PG and handler benchmark |
| AC-027 | Pass | Initial snapshot race closed | Recovery initial-boundary case; provider gate and populated-upgrade tests |
| AC-028 | Pass | Safe metadata retention and expiry | Actual cap/cleanup/concurrent-append tests and browser L |
| AC-029 | Pass | Normal delivery avoids extra work | No-sync contiguous event React test; empty-page downstream request proof |
| AC-030 | Pass | Prior TS-RT functionality retained |745 standard, 155/30 database and 17/20/54 preserved browser checks passed |

## 21. Automated test results

Collected unchanged baseline (all zero failures/cancelled/skipped):

| Command group | Passed | Duration |
| --- | ---: | ---: |
| Standard `npm test` |692|17.766s|
| Messaging PostgreSQL |128|41.796s|
| Realtime PostgreSQL |30|16.131s|
| Realtime browser |17|35.314s|
| HTTP workflow browser |20|64.464s|
| Live messaging browser |54|331.076s|

The browser baseline independently verified zero remaining fixture schemas, other database connections and listeners after each run. Ignored task logs are under `dist/ts-rt-008/`.

Collected complete implementation checks (all zero failures/cancelled/skipped):

| Command | Actual result |
| --- | --- |
| `npm test` |745/745; 17.843s|
| `npm run messaging:test:db` |155/155; 44.596s|
| `npm run realtime:test:db` |30/30; 9.085s|
| `npm run lint` |Pass; zero errors/warnings|
| `npm run messaging:typecheck` |Pass|
| `npm run realtime:typecheck` |Pass (production and test configurations)|
| `npm run realtime:client:typecheck` |Pass|
| `npm run realtime:build` |Pass|
| `npm run build` |Pass; production bundle `qK4HWbjdBhPfSp7miWtKv`|
| `npm run messaging:benchmark:recovery` |Pass; actual method/metrics in sections16–18|

All final browser suites passed on the same build below. Earlier failed preflights and their specific resolutions are retained in section 22; they are not counted as successful final runs.

Final browser results collected on `qK4HWbjdBhPfSp7miWtKv`, actual Edge 159.0.4402.55:

| Suite | Passed | Duration | Failed/cancelled/skipped |
| --- | ---: | ---: | --- |
| Preserved live messaging |54/54|423.058s|0/0/0|
| Preserved realtime browser |17/17|36.190s|0/0/0|
| Preserved HTTP workflows |20/20|78.785s|0/0/0|
| Durable recovery run 1 |24/24|523.991s|0/0/0|
| Durable recovery run 2 |24/24|515.794s|0/0/0|
| Durable recovery run 3 |24/24|522.427s|0/0/0|

The successful preserved live run retained every privacy, exact caret, strict ordinary 4/manual 2, 330 bidirectional paging and 20-draft bound check. Its own cleanup confirmed zero fixture schemas, other connections and application listeners. Artifact: `dist/ts-rt-008/legacy-live-authorized-results.json`. All remaining suites passed on that production build. The three recovery repetitions were consecutive, with no intervening runtime, test-source or build changes.

The three final silent-loss observations were 70.402s, 57.954s and 61.765s from the committed message. The independent60–90-second timer was already running before each commit, so detection can occur sooner than 60 seconds afterward. Every probe suppressed exactly one real committed notification, observed two bounded sync requests with at most one active, retained the same socket, and recorded zero private pushes, new WebSockets, navigation, manual refresh, focus, visibility, online/offline or pageshow events. No selected history was downloaded on Dashboard. Per-run logs, result JSON and safe case aggregates are retained under `dist/ts-rt-008/recovery-run1*`, `recovery-run2*`, `recovery-run3*`.

Final lint and all three typecheck commands were repeated after browser source froze and passed with zero errors/warnings. Before teardown, independent queries of both explicitly named test databases found zero fixture schemas, other connections, public application tables and temporary service roles. Only the verified task-owned disposable container `tutorseekers-rt008-867198` was stopped; its anonymous volume was automatically removed and the shared image was not removed. Real exclusive bind probes confirmed loopback ports 3000/3001/64647 available. Normal databases, `.env`, Railway and shared Docker resources were not changed. Aggregate evidence is `dist/ts-rt-008/final-cleanup-evidence.json`.

## 22. Failed diagnostic runs and their resolution

Focused setup proofs passed before the final complete matrix: large backlog B1/1 in 47.954s (all 1001 persisted UUIDs reachable, maximum 300 rendered, zero duplicates, 11 bounded sync requests/one active); off-window1/1 in 41.737s (10 bootstrap draft batches, zero ordinary paging batches, three intentional permission batches); finite retry1/1 in 33.011s (exactly four exhausted attempts across nine ordinary sends and settled reads, two manual authority passes, zero checks from the final empty page). These successes do not replace any required full-suite run.

The intentional old-production-bundle silent-loss RED failed exactly its convergence assertion after 115.147s (one test, zero passes, one failure, 126.321s total). This establishes the previously missing behaviour; it is not a harness failure or a passing final check. Its original output/results/aggregate evidence remain under `dist/ts-rt-008/silent-loss-baseline-red*`.

A new opposite-recipient-order PostgreSQL test initially failed its oracle: `SELECT version::text ORDER BY version` sorted the text output alias lexicographically after version 9. Qualifying `journal.version` fixed the test's ordering without changing production SQL, which already orders the bigint column. The expanded focused database suite then passed 24/24, including 16 actual concurrent multi-recipient commits.

The first full updated messaging database run passed 150/152. Two existing 010/011 upgrade fixtures expected current realtime readiness after applying only 011. They now retain their original preservation/missing-trigger assertions, additionally prove readiness remains false until 012 is applied, and then expect readiness true. Their focused recheck passed 24/24 in 3.562s. Intermediate typechecking also found a missing extracted browser `BrowserContext` type import and a root test union inferred with optional undefined headers; both type-only corrections were applied. Complete final validation passed as recorded in section 21.

The first Next production build failed TS2737 because three server bigint literals conflicted with the existing ES2017 web target. They now use the project's established `BigInt(...)` constructors; subsequent production builds passed. This did not require a TypeScript target or dependency change.

Real React RED-to-GREEN regressions also caught and fixed these defects before final browser validation:

- A workspace joining an already-synced Dashboard could leave its failed initial detail/history request unretried. Full recovery now joins or retries the selected snapshot before acknowledgement.
- A noninitial full snapshot could join a list request begun before its new boundary (observed stale count 0 instead of 5). Full recovery now starts a fresh owned list request after that boundary.
- Sync 404 cleared the selected row while retaining an unrelated cached row/draft (one cached row instead of zero); sync 401 during held fresh confirmation similarly retained two rows. Both now invoke the existing messaging-only cache/draft/URL disposal immediately, followed by independent current checks.
- A held selected recovery history request delayed a new credible permission denial until release. Superseding its selected-owned abort scope now releases that callback for the new access check while retaining required recovery completions and pending history.

Authoritative restoration clears the generic denied view only after a successful current full snapshot; erased drafts and URLs remain erased. Review also added an enabled initial-failure retry action and routed the existing mobile/desktop conversation refresh through durable recovery. The measured sparse cleanup workload showed why a short nonzero batch can reflect the 20-head fairness limit; the maintenance loop now continues within its fixed eight-batch budget until zero, with a dedicated partial-batch regression. These review corrections do not represent additional failed benchmark executions.

The first full recovery browser preflight passed 23/24. Its B backlog walk called the strict `orderedHistory` helper inside a polling predicate while history was legitimately protected during unfinished access rechecks; the helper's `items.length>0` assertion terminated the poll immediately. Ordering, deduplication and 1001-ID reachability had not failed. The test now awaits the actual final empty-tail recovery checkpoint and uses non-asserting readiness checks before invoking the unchanged strict helper. All 300-message and unloaded-read assertions remain. Focused recheck and final complete repetitions are recorded in section21. Native focus is additionally counted in final silent-loss probes because it is itself a valid production recovery trigger.

A cleanup verification probe for the restricted-web fixture initially failed JavaScript parsing from native PowerShell `node -e` quoting before connecting to PostgreSQL. The corrected stdin probe confirmed zero fixture schemas, temporary web roles and other connections; it did not represent a failed database regression.

The first updated legacy live run passed 50/54 in 385.360s. Two stale-response setup children timed out at `old.wait()` and caused their parent to fail: they expected Refresh conversation to issue an unconditional detail GET, while the durable flow uses a fresh selected summary when history is already loaded. The restriction had not been committed; this was not evidence of unauthorized visible content. The revised setup holds a real authorized summary200 and later real summary404 in one status-aware route, preserving every denial/filter/delayed-success/private-absence/generation/draft/URL assertion. The fourth failure was the isolated off-window test's expected-zero draft traffic during ordinary pagination (actual3); its passive ordering investigation and final result are recorded below. All 50 other legacy checks passed unchanged. Original output remains `dist/ts-rt-008/final-legacy-live.txt` as a retained failed-run artifact.

Two isolated off-window diagnostics were retained before changing setup. The first failed the page-progress wait in 52.294s, before reaching the zero-churn assertion. The second reproduced3 draft requests instead of zero in 29.781s and captured the actual cause: four successive client sync pages still reported `hasMore=true` during the paging measurement; draft requests at 17.074/18.079/19.090s followed recovery pages 4/5/6. Thus the test had started measuring ordinary paging before the 330-conversation durable backlog was applied. The corrected setup uses the existing Refresh messages action and awaits a new final-empty recovery checkpoint plus settled draft work before taking the unchanged zero-pagination-churn baseline. It neither suppresses recovery traffic nor alters rates, timeouts or production code. Final focused/full results follow in section 21.

The second OBrsh legacy execution also passed 50/54 (375.446s), for different reasons: the corrected delayed-summary denial and isolated off-window cases passed; selected B's heading was sampled during a legitimate access mask, manual refresh issued two intentional authority passes rather than the old single-pass assumption, and a late330-selection wait failed after all reachability walks with two browse429s requiring endpoint attribution. The revised fixtures keep the original URL/private-data/caret/generation checks, wait for current B authority, keep exactly four exhausted attempts during ordinary messaging, and explicitly bound the manual pre-boundary/post-boundary checks to two passes. They also trace ordinary browse status/deadline categories without identifiers and wait for an acknowledged post-application successor before paging. No rate or timeout was raised.

Independent review found one actual production issue beyond those setup assumptions: a client-forced full snapshot after Dashboard had already synced could receive a normal empty server page and finish without the required since-boundary request. Pure and real React regressions both failed before the correction. Continuation now includes the client snapshot flag; after acknowledgement that flag clears, so a post-snapshot check is mandatory and finite. Both regressions and the complete 745-test suite passed, then production bundle `qK4HWbjdBhPfSp7miWtKv` and all static checks passed. The entire final browser matrix passed on that bundle; earlier OBrsh preflights were not used as substitutes.

The first qK4 legacy attempt passed 50/54 in 351.287s. Its330 proof passed with no browse429s, and the corrected denial/off-window cases remained passing. Three remaining children sampled work before its proper boundary: a pending initial full snapshot retried after draft-lane exhaustion (fifth request at 8.672s after four attempts at 0.164/1.175/3.183/7.199s); a reconnect caret check observed the deliberately hidden/read-only editor; and a transient-summary test sampled the same pending draft state. Their main parent was the fourth failed result. The setup now mounts a fully synced workspace with no draft/fault interception, then requires a new cursor-linked post-application successor before beginning controlled work. Restoration checks wait for current authority and the same editable editor before running unchanged exact body/caret assertions; they do not reselect text or manually recover the outage.

Two further isolated finite-budget setup runs were retained. A 21.495s run still saw a fifth ordinary-phase check because acknowledging the initial selected read had itself created a journal row after the first setup checkpoint; setup now consumes that row with an empty editor before fault injection. The next 31.842s run proved exactly four attempts throughout nine ordinary sends, then observed three manual-phase checks rather than two. Source review and page ordering identified the final450ms displayed-read acknowledgement crossing the manual boundary. The fixture now waits for the real persisted read cursor to reach the displayed maximum before the manual marker, reasserts the ordinary attempt count remains four, and keeps the exact two intentional manual checks plus zero empty-tail checks. No limits, retry policy, timeouts or production code were changed for these diagnostics.

The subsequent qK4 full legacy run passed 52/54 in 400.549s; the only failed leaf was330, with its parent also failed. Its list GET actually returned429/Retry-After 11 during the third older-window walk. The final fixture isolates all five relevant pages on Dashboard, observes workspace unregistration, and reads the fixture user's existing browse window without changing it. The focused proof measured176/180 already used and 28 seconds remaining, waited for natural expiry before bulk setup, then passed the entire36-case parent in 164.700s (zero failures/cancelled/skipped). The 330 case passed in 57.088s including that policy wait, with every ID/window/anchor assertion intact and no429. Rates/counters were never reset or increased, and original assertion timeouts were retained.

After quota isolation, another full54 run passed 52/54 in 416.658s: the only failed leaf was the guardian retained-draft caret check, with its retained parent also failed. The prior helper checked the authorised body in one browser operation and focus/caret in another; an intervening legitimate mask could replace the text between observations. The final helper waits only for exact editable authorised text and no visible own-access check, then captures body/editability/focus/caret in one atomic DOM evaluation. Focus and 7..22 are asserted once from the first ready snapshot; they are never polled until matching, refilled or reselected. Independent review confirmed application selection restoration is synchronous in a layout effect. The focused guardian proof then passed its original exact positions, with reply-only/archive/transient siblings also passing.

The preserved HTTP workflow preflight passed 16/20 in 89.776s (three failed children and their parent). Two children read a temporary protected empty composer immediately after row/read transitions; sign-out waited for the obsolete detail GET rather than the current authorised summary. Targeted HTTP-only fixes wait for exact editable text, take one atomic body/focus/node observation, and hold the real summary200 before sign-out. Original selected URL, zero-read/one-All-fetch, global-count, stale-reply, private-DOM and focus checks remain, with captured textarea identity additionally checked. The complete HTTP suite then passed 20/20 in 78.785s. Final passing54/17 results remained valid because application/shared runtime source did not change. `tests/browser/messaging-browser.test.ts` is also part of the final modified verification inventory.

## 23. Manual testing instructions

Reproduce on Node.js 24 with the locked dependencies and an isolated local PostgreSQL 17/PostGIS database. Privately set the guarded `MESSAGING_TEST_DATABASE_URL` and `REALTIME_TEST_DATABASE_URL` values; never substitute a normal database. Set `MESSAGING_BROWSER_WEB_URL=http://localhost:3000` and `MESSAGING_BROWSER_REALTIME_URL=http://127.0.0.1:3001`, and build with the matching `NEXT_PUBLIC_REALTIME_URL` before running the browser suites. Distinct loopback hostnames keep web cookies off realtime transport. `MESSAGING_BROWSER_EXECUTABLE` can select the installed browser; these collected runs used Edge 159.0.4402.55 headlessly on Windows/PowerShell with Node 24.10.0/npm 10.8.2, without downloads. Mobile cases exercise emulated viewports, not physical devices.

Run the commands in section 21 and then `npm run messaging:test:live`, `npm run realtime:test:browser`, `npm run messaging:test:browser` and `npm run messaging:test:recovery`. The recovery suite must complete successfully three consecutive times on the same final production bundle; a focused success or a partly failed run does not satisfy that requirement. The harness creates fictional accounts and drops only its own generated schemas; its production guard refuses Railway/non-loopback databases. Reserve the configured ports and run browser suites sequentially.

Use an isolated migrated local database and two fictional authorized members. Open Dashboard on one device and Messages on another; disconnect the first, send messages/read/archive from the other, reconnect and compare the navigation badge with PostgreSQL totals without opening Messages. Repeat with a selected history, an unsent draft/caret and an older-message anchor. Suppress a single real notification only through the trusted test listener fixture and leave the recipient visible/online without other activity for 90 seconds plus bounded processing. Confirm chronological unique recovery and no unsolicited read advancement.

Revoke/restore a verified guardian link through supported SQL while a recipient is disconnected, then recover. Confirm restricted content stays unavailable, old generation drafts are erased and restored access starts empty. Backdate only isolated metadata to exercise retention, then check full fallback preserves actual messages. Hold sync, draft and inbox routes independently while performing selected access invalidation; confirm those checks proceed. Sign out or switch accounts during held work and confirm late responses cannot reappear. Inspect the existing browser suites for reproducible automated equivalents.

## 24. Railway deployment instructions

No Railway or production changes have been made. Apply all pending migrations through 012 using the existing web pre-deploy `npm run db:migrate`, without reset. Use the existing stable `BETTER_AUTH_SECRET`; no new secret is required. A restricted web writer needs SELECT/INSERT/UPDATE on the state table and SELECT/INSERT/DELETE on the journal, plus required invoker function EXECUTE and existing business permissions. Journal UPDATE/direct state DELETE are unnecessary. Apply the realtime metadata SELECT, floor-column UPDATE, journal DELETE and cleanup EXECUTE grants in [realtime permissions](realtime.md#database-permissions). Existing owner-based migration credentials already own the objects; realtime must retain narrow credentials.

Deploy one realtime replica, verify `/ready`, LISTEN subscription, existing session invalidation and metadata maintenance, then deploy the web build. Existing old web writers are covered immediately by database triggers; old clients continue using unchanged socket contracts. New web on an unmigrated database fails safely and must not be released before 012. Verify two-device messages/reads/archive, Dashboard silent loss, selected/draft revocation and eventual metadata retirement. Monitor aggregate cleanup errors/budget exhaustion, recovery failure/retry counts, endpoint429/503 and pool latency. Do not log private cursor headers.

If the web writer is a separate restricted principal, coordinate its metadata grants with activation of 012: apply migration/grants atomically in the controlled database rollout where supported, or pause writes until both are complete. Otherwise existing writer binaries can encounter new invoker-trigger permission errors between migration commit and grants. The normal owner-based web migration/application principal already has the new object rights. This is an operational ordering requirement, not a new runtime service or configuration flag.

## 25. Rollback guidance

Roll back compatible web/realtime binaries while retaining 012 and its grants. Old writers still produce journal metadata through the database triggers, and the per-user cap continues to apply. Old realtime does not run age cleanup, so age retirement resumes only with a compatible maintenance process; monitor the bounded retained metadata during that period. A changed authentication secret invalidates outstanding cursors into safe full reconciliation. Do not delete actual messages, archive/read state, participants, generations or journal tables, and do not rewrite applied migrations. Removing 012 would require a separately reviewed forward migration and compatible readiness expectations.

## 26. Outstanding risks or limitations

Local isolated PostgreSQL/Edge results do not establish Railway latency, multi-region behaviour, physical mobile-device behaviour or production capacity. Existing per-member limits can apply to heavy bursts or multiple active tabs; recovery respects their real deadlines. Browser throttling, sleep, outages and contention can extend the visible-online integrity interval. Recovery reconciles current state and does not guarantee that every transient intermediate state is rendered. The deployment remains one realtime replica. Business-transaction deadlocks remain retryable as documented; deterministic recipient ordering is not universal deadlock freedom. Scheduled age cleanup can lag under locks/load, while every append still enforces the per-user cap; normal vacuum/reuse remains necessary. Staging rollout and production load assessment remain operational work.

## 27. Recommendation on readiness for TS-RT-009

Ready to begin the separately scoped TS-RT-009 from this verified local baseline. Apply 012/grants in the documented order and validate staging before making production capacity or deployment claims. TS-RT-009 has not been implemented.
