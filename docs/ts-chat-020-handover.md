# TS-CHAT-020 — authorised group-message search

Baseline: `76e6aba77c541a2d2b5d67d2d87e1c632b9ac18a` on origin/main.
Branch: `feature/ts-chat-020-chat-message-search`. Main is not a work branch for
this ticket. Unrelated local environment-example edits remain outside its commit.

TS-CHAT-020A corrects cooldown preservation and the distinction between pending
context and accepted historical navigation. See the [corrective handover](ts-chat-020a-handover.md)
for root causes, request ownership, timer lifecycle and fresh validation evidence.
Pending navigation retains the previously authorised conversation; cancellation
does not establish an empty historical mode. Clear/Close preserve a same-owner
cooldown, and its one timer restores availability without submitting anything.
Explicit Return/Jump to latest closes search and resumes through canonical live
reading; ordinary cancellation keeps read observation paused.

## Behaviour and user experience

Search messages in the current room from the conversation header. Desktop uses
an adjacent panel; narrow screens use the existing accessible Dialog sheet
pattern, qualified at 320px. Enter or Search submits explicitly. Typing never
searches. Clear resets criteria/results. Escape/Close cancels outstanding work
and restores the trigger; selecting a result instead focuses the authorised
message. The existing composer, draft, send controls, presence and typing hooks
remain independent.

Search is case-insensitive PostgreSQL `simple` full-text search. Multiple terms
use AND semantics. Queries are NFC-normalised, trimmed and whitespace-collapsed;
2–100 Unicode characters, at most ten whitespace terms and at most ten expanded
PostgreSQL lexemes are allowed. Plain input goes through parameterised
`plainto_tsquery`, so boolean/prefix syntax is not executable search syntax.
There is no substring matching, stemming, fuzzy search, accent folding, cross-room
search or arbitrary author directory. My messages only derives the identity from
the current trusted actor. Names, common educational words, numeric terms and
ordinary Unicode remain supported by the native parser. Hyphens/punctuation may
split/expand lexemes; a single-character query is rejected, though single-letter
lexemes can remain when punctuation or other terms make the whole query long enough. Symbol-only
queries receive helpful feedback before any fallback scan; none exists.

From/To dates are explicitly **UTC calendar dates**, while result timestamps are
localised. Dates must be real Gregorian days in years 0001–9998 and From cannot
exceed To. The inclusive To date becomes the following UTC midnight exclusive
bound. UTC days remain 24 hours across both London daylight-saving transitions;
they do not purport to be London-local calendar dates. Message bodies/timestamps
remain immutable. Native current-day filters and PostgreSQL boundary comparisons,
including both interpretations of the repeated autumn hour, are covered without
disabling timestamp guards to manufacture historical rows.

Results show approved author name, You when applicable, local time and a plain
excerpt capped at 240 Unicode characters. PostgreSQL headline selection locates
relevant text with empty markup markers; React escapes all returned text and
marks literal matching word segments using safe React elements. No database HTML
is trusted and no dangerouslySetInnerHTML is used. Retired authors use the
canonical Former member fallback. PostgreSQL may normalise HTML-like preview
formatting; the persisted original remains unchanged.

## API and authority

`POST /api/chat-rooms/[roomId]/messages/search` uses X-Chat-Context and JSON:

```json
{"query":"algebra homework","fromDate":"2026-12-01","toDate":"2026-12-20","mineOnly":false,"limit":20,"cursor":null}
```

Optional date filters/cursor may be omitted. Limit defaults to 20 and cannot
exceed 50. Replies contain only items `{id,preview,displayName,createdAt,
isOwnMessage}` and an opaque cursor; no total count or internal sequence.

`POST /api/chat-rooms/[roomId]/messages/search-context` accepts messageId and an
optional opaque context cursor. It returns an authorised target identifier,
at most 51 safely projected messages and independent older/newer cursors. Initial
context is up to 25 permitted messages on each side plus the target. Subsequent
context pages replace, rather than append to, the bounded window. They do not
request each intervening history page. A missing/removed/blocked target returns
a generic MESSAGE_UNAVAILABLE, discarding stale previews rather than displaying
cached former content.

Both routes use existing current authentication, origin checks, bounded JSON
reader, trusted room context and private/no-store response conventions. Unsupported
properties, arbitrary sender IDs and client roles are rejected. Search and normal
history share `requireRoomMessageContext`, the canonical transaction and
`canReadRoomMessages`. Current sessions, account eligibility, owner availability,
room lifecycle, membership/admission/generation/history boundaries and bilateral
blocking are enforced afresh. Administrator/tutor roles confer no ordinary-search
bypass. Archived/locked rooms follow canonical reading policy; suspended/expired
rooms deny access. Removed originals are excluded before pagination through the
shared moderation SQL. Neither case evidence nor safeguarding notes are searchable.

## Pagination, context and read state

Search uses descending canonical sequence keysets with an initial upper snapshot.
New appends enter a new explicit search, not an existing continuation. Every page
rechecks current authority and moderation; the snapshot never freezes permissions.
The existing encrypted workflow-token codec is reused with distinct search/window
action bindings. Tokens bind account/session/room, exact current membership fence,
visibility stamp, ten-minute expiry, snapshot and position. Search cursors additionally carry a server-keyed digest
binding the normalised criteria, dates, mine flag and page size. No plaintext search
criteria appear in publicly decodable payloads. Stale tokens discard protected
results and invite an explicit fresh search.

Historical results are held separately from the live controller. Fresh context
projections render through the same keyed history component, retaining an already
loaded message element and giving it accessible focus. Its viewport movement
respects reduced motion. The live controller's checkpoints and bounded retention
are not replaced by context cursors. Return to latest performs a canonical latest
read, establishes the live viewport and resumes ordinary read behaviour.

Search, pagination and context do not advance read cursors. Opening search pauses
automatic read observation; closing it alone does not mark intervening messages
read. Resume live reading, Return to latest, or deliberate interaction with the
normal history restores ordinary observation. Explicit pre-existing read actions
remain explicit. Composer drafts stay in their original controller throughout.
No search action creates a message, acceptance metadata, delivery receipt or
notification.

## Realtime, privacy and resource bounds

Existing room/session invalidation paths conceal and retire protected search
work on access uncertainty. Reconnect requires acknowledged current room authority.
Results are discarded and require explicit resubmission; no hidden automatic
search loop restores them. Message moderation withdraws affected previews and
cancels potentially stale in-flight results; restoration requires an explicit
search. Ordinary incoming messages do not rerun search. Epochs plus AbortController
prevent older responses restoring newer/closed/retired views. Logout/account/room
replacement clears all search criteria and results. No search text/results are
written to URLs, localStorage, sessionStorage, IndexedDB, analytics or histories.

Default durable allowance is 20 requests/account/60 seconds, independent of
ordinary send/history budgets and shared by search/context across rooms, tabs,
devices and web instances. `CHAT_SEARCH_REQUEST_LIMIT` accepts integers 1–60.
429 uses Retry-After, preserves criteria and never automatically resubmits.
`CHAT_SEARCH_STATEMENT_TIMEOUT_MS` defaults to 2000 and accepts 250–5000. Existing
canonical authentication/lock deadlines remain. Client requests have a 12-second
abort ceiling. A request abort closes only its exclusively checked-out PostgreSQL
client through the installed driver's public end method; canonical cleanup
removes the aborted client from the pool. Other callers without a signal retain
their existing transaction/release behaviour. Actual lock-wait cancellation,
statement expiry and successful subsequent pool use are tested.

Client retention is at most 100 search previews, one context window of 51 and one
active search/context request; older work is cancelled. There is no worker,
additional socket, polling, external service or search-history table. Existing
SQL observability records only command kind, fixed status classes, counts,
durations and pool/process data. Added request labels are only room-search and
room-search-context. Request bodies, criteria, previews, identities, tokens and
cursors are never passed to instrumentation. API errors use safe fixed projections.
Operators must also keep PostgreSQL/proxy request-body and bind-parameter logging
disabled; application code cannot override an external logging configuration.

## Database, restricted grants and deployment

Additive migration **036_chat_room_message_search.sql** adds a GIN expression
index exactly matching `to_tsvector('simple'::regconfig,body)` and the independent
chat_room_search_rate_limit table. There is no duplicate application message-body
table or stored search vector/body copy; original messages are unchanged.
Historical migrations 001–035 are untouched. The deployment reference catalogue
is generated with the supported `npm run deploy:manifest` in a guarded fixture.

A restricted web principal retains its existing canonical message/body/name and
authority reads, plus schema USAGE and the following narrow new grants:

```sql
GRANT SELECT("userId","windowExpiresAt","requestCount"),
      INSERT("userId","windowExpiresAt","requestCount"),
      UPDATE("windowExpiresAt","requestCount")
ON application_schema.chat_room_search_rate_limit TO web_writer;
```

No DELETE, ownership, superuser, elevated function or new realtime/notification
grant is required. Search uses existing message-body SELECT already required by
normal web history. Effective web privileges are in the canonical deployment
inventory. Realtime's protected inventory automatically includes the new private
rate table. Native restricted LOGIN tests prove web search/context/budget success,
secret/history-reader denial and nonownership/no elevated attributes. Existing
preflight negative fixtures are retained and extended for missing new grants and
forbidden realtime reads.

The established migration runner is transactional. A normal CREATE INDEX takes
a SHARE table lock that permits readers but blocks writes for its build; it is
not silently changed to CONCURRENTLY inside a transaction. Before Railway rollout,
review table size/capacity, backups and an appropriate controlled write-maintenance
window, drain writers, apply migration 036 with the migration owner, apply reviewed
grants and run deployment preflight using each actual runtime principal. Allow
normal ANALYZE/autovacuum statistics and verify representative plans before full
traffic. Then roll out compatible web instances. Existing realtime event contracts
and services are unchanged. Very large production indexes may need a separately
reviewed nontransactional concurrent-index procedure; this ticket does not execute
one or alter production data.

Rollback web to the previous compatible build to remove search UI/routes. Retain
036/index/rate table and the existing history/content migrations; do not drop or
rewrite message data, reset read state or delete active membership records. If a
later operational index removal is justified, use a separate reviewed migration.

## Validation and qualification

The production query first materialises at most 101 eligible IDs. When there are
at most 100 it sorts that bounded set; otherwise it uses the ordinary descending
room-sequence path. This avoids the planner's ordered LIMIT preference starving
rare-term GIN access on large histories, while keeping common-term work bounded.
All visibility, history, date and actor predicates precede this stage. Its internal
count is limited to 101 and is never exposed as a search total. No planner settings
are forced. Qualification imports the actual production SQL.

Local disposable PostGIS 17 qualification used the same hardware, two container
CPUs and 1 GB memory. Additional rooms, pre-admission rows, bilateral blocking and
real moderation removals were present. Times below are individual EXPLAIN ANALYZE
execution measurements, not network latency guarantees.

| Measurement | 10,100-message room | 100,100-message room |
| --- | ---: | ---: |
| Common term | 2.317 ms | 2.460 ms |
| Multiple terms | 2.320 ms | 2.434 ms |
| Frequent term | 2.886 ms | 2.371 ms |
| Rare term, executed GIN bitmap path | 1.977 ms | 2.892 ms |
| Absent term, executed GIN bitmap path | 1.930 ms | 2.700 ms |
| Current-day date filter | 2.334 ms | 2.519 ms |
| Future date, no match | 1.645 ms | 18.630 ms |
| Mine only, no match | 1.631 ms | 13.022 ms |
| Hidden-row continuation | 2.366 ms | 2.524 ms |
| Context target / older / newer | .067 / .156 / .173 ms | .079 / .165 / .164 ms |
| GIN build | 153.632 ms | 1,400.788 ms |

Canonical ordinary-send measurements use five warmups and 50 samples per side,
with the index absent/present in the same isolated fixture. At 10k, median was
13.2163 / 13.3282 ms (+0.85%); p95 17.8328 / 16.1956 ms. At 100k, median was
12.9394 / 13.0325 ms (+0.72%); p95 16.6998 / 15.9245 ms. These small local deltas
are descriptive, not a universal production overhead promise. The database
retains freedom to use a sequential path for highly selective date/author
no-match combinations; measured 100k cases were 13–19 ms, within the configured
statement deadline. No additional date/author index was justified by these plans.

Initial qualification exposed the rare-term ordered-plan issue, and initial
browser runs exposed context navigation/focus and moderation-cancellation races.
The production query, focus handling and cancellation state were corrected;
permanent regression assertions remain. Failed evidence is retained alongside
successful runs rather than reported as passing.

The final review also routed the existing Jump to latest action through the same
return-to-live path when search context/read pause is active; its browser assertion
checks that historical mode is removed. Strict browser-fixture typing was repaired.
The full database command initially reported 615/616 passing because the existing
clean-install table inventory omitted the new additive budget table. Only that
expected inventory was extended, retaining the exact-schema, no-seed and no-PII
assertions. All five migration-file tests then passed; the other 615 database
cases had already passed against unchanged implementation code.

The full unit command initially reported 3,184/3,186 passing: two observability
tests assumed the entire operation registry contained only private messaging.
The fixed histogram bound is now explicitly 80 (16 operations × five status
classes), and the exact fourteen private-messaging operations remain asserted
separately from the two new search labels. All 51 tests in the affected
observability/search files then passed. No runtime code or privacy assertion was
weakened to address these inventory updates.

Final command results and resource-cleanup evidence follow below. Ignored logs,
redacted plans, screenshots and execution fingerprints are retained under
`dist/ts-chat-020`; no disposable credentials are committed. Exact final-commit
GitHub Actions results are recorded on the draft pull request.

### Final local validation record

| Command / coverage | Result |
| --- | --- |
| `npm run chat:typecheck` | Passed |
| `npm run deploy:typecheck` | Passed |
| `npm run messaging:typecheck` | Passed |
| `npm run realtime:typecheck` | Passed |
| `npm run realtime:client:typecheck` | Passed |
| `npm run perf:typecheck` | Passed |
| `npm run lint` | Passed, no warnings |
| `npm run deploy:manifest` | Generated through the supported isolated fixture |
| Deployment preflight integration file | 85 passed |
| `npm run chat:test:search:db` | 33 passed |
| `npm run chat:test:db` | 615/616 initially; sole inventory failure corrected, all five migration-file tests passed afterwards |
| `npm test` | 3,184/3,186 initially; both inventory failures corrected, affected search/observability files 51/51 passed afterwards |
| `npm run chat:test` / `npm run chat:test:content` | All their files included in the broader unit command; no separate redundant run |
| `npm run build` / `npm run realtime:build` | Both passed after final runtime changes |
| `npm run chat:test:search:browser` | 9 passed |
| `npm run chat:test:messages` | 9 passed |
| `npm run chat:test:reliability` | 1 passed |
| `npm run chat:test:moderation` | 21 passed |
| `npm run chat:test:safeguarding` | 1 passed |
| `npm run chat:test:content:browser` | 1 passed |
| `npm run chat:test:safeguarding-alerts` | 1 passed |
| `npm run perf:chat-search -- --large` | 100,100-message qualification passed |
| Native 10k production-plan qualification | Passed, also included in search/full database suites |

There are 43 passing final browser tests across seven sequential commands, with
exit code 0 and natural termination. Search screenshots are in
`dist/ts-chat-020/release-search-browser/browser/`. Search browser assertions cover
explicit submissions, pagination, UTC/mine filters, safe highlights, drafts,
unchanged reads/private state, existing-node focus, one bounded unloaded-target
request, both latest actions, live arrivals without reruns, real moderation,
320px no horizontal overflow, Escape/focus, genuine cooldown, logout/account
replacement and delayed-response access withdrawal. Existing reliability evidence
includes 120 real messages over 60 seconds, zero gaps/duplicates, a genuine
56-second cooldown and maximum one concurrent protected read per session.

The two full local commands' inventory-only failures and their focused repairs
are explicit above; they are not represented as successful full-command reruns.
All other cases passed against unchanged implementation. The final commit must
also pass the complete GitHub `application` and `database-and-smoke` jobs; their
fresh results and workflow URL belong in the draft PR completion record.

### Resource and workspace audit

At 2026-12-21 10:20 UTC, both cleanup audits found zero fixture/user schemas,
public user relations, temporary roles, client backends, prepared transactions
and replication slots in all three disposable databases. The guarded cleanup
removed only container `tutorseekers-ts-chat-020-test`, its one owned anonymous
volume and its private configuration. Five pre-existing containers and four
volumes were preserved. Ports 64850, 64784 and 64785 were rebound successfully.
No development/production database was reset or altered by cleanup. The audited
proof and immutable command ledger remain in ignored `dist/ts-chat-020`.

The original unrelated `.env.example` bytes are preserved; only this ticket's
five-line configuration append is staged. Its remaining user diff is three
additions and one deletion. No dependency, production service, external search
infrastructure or main-branch change is part of this ticket.

## Limitations

This feature intentionally searches one authorised room and ordinary message
bodies only. Native simple-parser tokenisation, UTC date selection and the
explicit 100-preview/51-context retention limits apply. A stale authority or
moderation fence requires explicit resubmission. Search may be unavailable during
a database outage or SQL deadline; normal error recovery never scans loaded
browser messages as a fallback. Production cardinalities, skew, concurrency and
index-build duration require operational qualification beyond this local fixture.
The transactional index build requires the deployment planning described above.

## Changed-file map

- Migration 036, deployment permission inventory, generated manifest and preflight
  regressions define the new index and narrow search-budget privileges.
- `shared/server/room-message-search-sql.ts` holds production search/context SQL;
  `src/lib/chat-rooms/search-*` and the two message route handlers implement
  validation, canonical authority, budget, tokens and safe response projections.
- The existing message repository exports its shared authority/projection helpers;
  the transaction helper adds optional cancellation without changing other callers.
- `src/components/chat-messages/search-*`, workspace and its existing realtime
  moderation callback provide explicit search and isolated historical navigation.
- Unit, native integration, restricted-role, performance and browser tests plus
  `benchmarks/chat-room-search.ts` qualify the implementation. Package scripts,
  chat typecheck and CI include the new checks.
- Environment examples, README, chat-room/moderation/deployment documentation and
  this handover describe configuration and rollout. No dependency was added.
