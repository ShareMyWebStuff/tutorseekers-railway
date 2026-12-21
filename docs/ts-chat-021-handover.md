# TS-CHAT-021 — Group replies and quoted-message navigation

## Implementation and user experience

Replies are ordinary chronological group messages with one optional immutable
original-message relationship. Reply appears in the existing message menu for
permitted peer and own messages, including replies. It selects the authored body,
not an ancestor tree. The composer shows a compact plain-text preview. Switching,
Cancel reply and Escape preserve text; Enter, Shift+Enter and IME handling retain
their existing meanings. An unavailable selection requires explicit cancellation
or a new selection before another new send. No automatic ordinary-message fallback
or retry is introduced.

Message bubbles render an escaped author label and at most 160 Unicode code points
of compact original text. An unavailable quote renders only “Original message
unavailable”. There are no nested controls, HTML execution, Markdown or link previews.
Quote and menu controls have 44px touch targets. At narrow widths the reply-enabled
header and composer have scroll bounds and history retains a visible minimum; a
long preview cannot consume the whole conversation. Acknowledged messages and
canonical history share stable message keys, keeping an open own-message menu
mounted when the acknowledgement joins history.

## Schema and integrity

Additive migration `037_chat_room_message_replies.sql` adds nullable
`chat_room_message.replyToMessageId`, a self-referencing UUID foreign key with
`ON DELETE NO ACTION`, and an invoker-only, PUBLIC-revoked reply INSERT guard.
It stores no original body, name, email, sequence or recursive quote projection.
Existing rows receive NULL without backfill. No index is added.

The existing message allocator runs before the new alphabetically ordered reply
guard. The guard independently requires a different existing message in the same
room with a strictly preceding canonical sequence. Existing immutable-message
guards reject relationship UPDATE/DELETE. Self-reference, cycles, missing parents
and cross-room pointers cannot be committed, including direct SQL. A failed write
rolls back sequence allocation and all other transaction effects. Existing history,
read cursors and indexes survive a populated 036-to-037 upgrade.

## Submission and retry contract

The existing message POST accepts `body`, `clientMessageId` and optional UUID
`replyToMessageId`. Null, empty or malformed IDs and client-supplied quote/author
objects are rejected. Original lookup uses current canonical room, membership
history, moderation and bilateral-block policy inside the shared persistence
transaction, before content acceptance or sequence allocation. Missing, cross-room,
blocked, removed and pre-admission originals have the same generic
`REPLY_TARGET_UNAVAILABLE` response. Normal origin, session, request-size and
private/no-store response rules apply.

The lower persistence helper and public web DAL share this validation. Account,
session, room and membership locks retain their existing order. Canonical blocking
and moderation already conflict on those authority locks; no new parent-lock order
is introduced. Native gate tests exercise both transaction orderings for concurrent
blocking/removal and reply submission.

Logical identity is UUID + exact authored body + nullable original ID. Every
ordinary/reply substitution and changed target conflicts. An authorised accepted
replay happens before new-target/content acceptance checks, so parent removal or
creation being disabled does not make a saved reply ambiguous. Replay returns a
fresh safe current quote and consumes no additional spam allowance. It never
bypasses current room/session/admission reading authority.

Unknown submissions retain only original UUID, authored text and optional target
ID in the existing bounded recovery collection. Retry keeps that exact identity.
[TS-CHAT-021A](ts-chat-021a-handover.md) corrects the original ownership check.
Local draft and selection revisions are captured at first submission and survive
retries. Reselecting the same original or editing text away and back creates a
new intent. Resolve any matching unconfirmed message with Retry message or
Dismiss reminder before sending a new copy. Acknowledging a prior send cannot
release an invalidated selection. Failed attempts never cache an original body
or author.

## Viewer-specific projection and safeguarding

Every safe message path uses the same batch projector: initial/older/newer history,
retained-ID authority, reconciliation, acknowledgement/replay and search context.
Available quotes contain only `status`, `id`, `displayName`, `preview` and
`moderationRevision`. Unavailable quotes contain exactly `{status:"unavailable"}`;
there is no hidden target ID, name, excerpt, sequence or removal reason. A removed
child contains no quote. Deleted peer authors retain “Former member”.

The original must be in the same room, within the viewer's current history boundary,
unremoved and unblocked in both directions. A readable child can survive an
unreadable original. Late admission and rejoining never recover earlier quoted
content. Administrator status and room management do not grant member-facing
history access. Current session, account, tutor-owner eligibility, lifecycle,
membership restriction and posting policy remain canonical.

No content is copied to moderation evidence, notification payloads or logs merely
because it was quoted. Existing reporting and safeguarding authority are unchanged.
Removing a child does not alter its original; removing an original does not cascade
to its children.

## Realtime and historical navigation

Existing content-free parent moderation events already reach permitted current
viewers independently of whether the original is retained in their local history.
Clients scan only their bounded retained quotes and selected composer target.
They immediately conceal affected quotes, including own acknowledgements and
historical context, and latch an invalidated composer selection. Parent revision
fences prevent older HTTP responses from restoring removed content. Restore events
carry no body: recovery needs fresh authorised projections and never automatically
restores a cancelled/invalidated composer selection.

TS-CHAT-021A also corrects foreground socket loss. Losing an established room
subscription conceals retained and provisional quotes, invalidates a selected
reply and discards protected search context. Ordinary HTTP messaging stays
available under current authority. Quote recovery needs a fresh server response
started under the new subscription. The existing reconcile/authority request can
check one optional composer `replyTargetId` outside the retained page. It is united
into the same SQL batch, returned separately as a safe `replyTarget`, and excluded
from normal `allowedIds`/`updatedMessages` unless the caller already requested it.
The existing 200-ID public retained bound is unchanged; the internal union is at
most 201. Exact selection-version checks fence responses for old selections.

Quote navigation reuses the TS-CHAT-020A search/context controller and account
budget without requiring the search panel or keywords. Loaded originals retain
their DOM node; unloaded originals use a bounded authorised context window. Drafts,
selected replies and live checkpoints survive. Read progression stays paused until
explicit return to latest/live reading. Cooldown, cancellation, accepted-window
ownership and late-response protections remain intact. A target-specific denial
hides that original and its quotes while retaining other permitted children;
current bounded reconciliation checks remaining content. Broader authority failure
still conceals protected state.

The workspace checks the controller's operation epoch before acting on a completed
quote navigation, including a rejected/retired request. Cancellation alone cannot
stop an already decoded response body: a retired request must not interpret a newer
request's error state as its own and clear a newer reply selection. A permanent
browser regression holds a real authorised 200 response body, completes a replacement
with a typed unavailable error, then releases the old body. The earlier build failed
the newer-selection assertion. Return-to-latest focus also owns a composer-intent
version, so later Reply, Cancel or editing actions cannot lose focus to an older
navigation completion.
The explicit Resume live reading control stops pointer/key propagation to the
history's generic resume handler. Otherwise pointer-down could remove the button
before its click performed the authorised latest-page replacement. The browser
fixture asserts the resulting bounded current page, including its authorised
original, rather than assuming an extra request must be issued when work coalesces.

Restored historical quotes use the existing authority endpoint for at most 51
window messages and one target. One active request and one coalesced follow-up
bound recovery. A background projection does not create new navigation intent,
move focus or reset a context cooldown. No new endpoint, connection, database
event, public body event or realtime role grant is introduced.

## Search, content, unread and notifications

The existing GIN expression and search query index only each message's authored
body. Quoting an original never makes its words independently match a child.
Historical search context uses the same quote projector.

Content/link/contact/phrase checks and burst/duplicate fingerprints evaluate only
the authored body. Changing target does not evade duplicate detection. An invalid
target creates no accepted-content metadata or message side effects.

One accepted reply is one message, one normal unread increment and the existing
eligible group-notification event. Replay remains deduplicated. Room mutes,
preferences, active-room suppression and blocking retain their existing rules.
No dedicated reply notification or private message is created; quote text and
relationship metadata are not added to push/email/tab-channel payloads.

## Bounded queries and measured performance

The production projector resolves one bounded UUID batch with `unnest` and
`LATERAL ... LIMIT 1` indexed child/original lookups. The limits bound lookup work
in production rather than changing session planner settings. Plans choose the
existing `chat_room_message_id_room_unique` index. The original plain join was
rejected during qualification because the planner scanned all original messages;
the final regression forbids message-table sequential scans and asserts at most
one row per indexed lookup. Small user/block/moderation tables may legitimately
use their ordinary planner-selected scans.

No recursive traversal or per-message network query is used. A page uses one quote
batch in place of its previous author batch; output and relationship state are
bounded by page/retained/context limits. SQL work is approximately
O(P log M), with at most two indexed message lookups per requested row and existing
current-policy checks; memory is O(P), not O(room history or descendants).
Ordinary inserts skip parent validation. Replies add one indexed target check;
the migration guard independently checks integrity. Moderating a popular original
does not enumerate or rewrite descendants.

The standalone `npm run perf:chat-replies` and permanent native performance test
use the actual production SQL, normal triggers and PostgreSQL planner, at least
10,000 authored messages with 70% seeded replies, popular originals, pre-admission
and blocked parents, removed shared original and a 100-message chain. Measurements
include current canonical transactions, older history, retained validation,
context, concurrent replies and removal. Before/after 037 ordinary INSERT uses
identical raw SQL and the existing FTS index; it excludes web authentication and
is not presented as a before/after full-stack benchmark. Hardware latency is
evidence, not a shared-CI gate.

Measured on 21 December 2026 using one owned local PostgreSQL 17.12/PostGIS
container limited to two CPUs and 1 GiB. The standalone fixture contained 10,253
messages, 7,145 replies and a 100-message chain. Thirty insertion samples followed
five warmups on each side of the migration, using identical hardware and SQL.

| Operation | Median / observed time | p95 | SQL statements |
| --- | ---: | ---: | ---: |
| Ordinary raw INSERT before 037 | 3.172 ms | 3.908 ms | 1 plus existing triggers |
| Ordinary raw INSERT after 037 | 3.226 ms | 3.914 ms | 1 plus existing triggers |
| Current canonical ordinary transaction | 13.008 ms | 15.467 ms | existing canonical path |
| Current canonical reply transaction | 14.296 ms | 21.014 ms | canonical path plus target check |
| Initial history, 1 / 50 / 100 rows | 20.747 / 19.410 / 20.021 ms | single observations | 19 each |
| Older history, 50 rows | 20.005 ms | single observation | 19 |
| Retained validation, 200 rows | 23.563 ms | single observation | 19 |
| Search context, 26 rows (maximum 51) | 25.067 ms | single observation | 22 |
| Remove a heavily quoted original | 32.790 ms | single observation | no descendant enumeration |
| Ten distinct concurrent replies | 159.816 ms total | one batch | ten canonical transactions |

The raw ordinary INSERT median changed by +1.68%; these are local observations,
not a guarantee or an authentication-inclusive before/after comparison.

Actual `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` results for the production
projector were 1.136 ms / 50 rows, 2.030 ms / 100 rows and 2.618 ms / 200 rows.
Each plan starts with the bounded UUID function scan, then indexed child and
original lookups using `chat_room_message_id_room_unique`. Child lookups returned
one row per iteration (50/100/200 loops); original lookups returned at most one
row (50/100/103 loops, with memoisation for shared parents). The 200-row plan's
message lookups used 600 + 306 shared-hit blocks and zero physical-read blocks.
No message-table sequential scan, recursive union, N+1 network query or new index
was used. The permanent qualification asserts those structural properties and
checks unavailable projections after removing the popular original.

Reproducible JSON plans and timings are retained in
`dist/ts-chat-021/delivery-perf-chat-replies/output.log`; the native performance
test invokes the same helper and production SQL in CI. Functional database and
browser qualification cover independent viewers, moderation, blocked originals,
admission history, exact retries and complete resource cleanup.

## Permissions, deployment and rollback

The generated deployment manifest includes migration 037's column, FK, guard and
function catalogue. Web column privileges add SELECT and INSERT of
`replyToMessageId`; UPDATE/DELETE, ownership and superuser are unnecessary. An
actual NOSUPERUSER/NOINHERIT native web LOGIN proves creation/projection and
rejection after its narrow INSERT privilege is revoked. Preflight negative cases
cover the missing guard/grant and forbidden realtime SELECT of the relationship.
Realtime, push and email readers receive no new access.

Follow [the deployment runbook](chat-production-deployment.md#reply-rollout-and-rollback-ts-chat-021):
apply 037 with the migration owner during normal controlled DDL maintenance;
apply reviewed actual-schema web grants; run catalogue and actual-role preflights;
deploy reply-aware readers/writers with the strict boolean creation flag false;
drain incompatible web/browser clients before enabling true on all writers.
Default-off creation never disables projection of stored replies.

Rollback creation by setting false everywhere and retaining migration, relationships,
grants and reply-aware reading/replay code. Do not return to pre-021 writers that
ignore target identity. Do not reverse the additive column or discard relationships
as an automatic rollback. No production database, Railway service or configuration
is changed by this implementation.

## File map and validation evidence

- Database: migration 037; deployment manifest, permission inventory and negative
  preflight/catalogue fixtures.
- Shared/server: quote DTO/validation/preview, creation flag, shared message columns,
  canonical persistence, safe batch projection, message/search API and contracts.
- Client: send/authority transport, message controller, stable keyed history,
  message menu, composer/workspace, existing search/context controller/transport
  and existing moderation callback.
- Permanent tests: reply unit, native visibility/authority/concurrency/integrity,
  migration/native-login/performance, authenticated browser workflows and existing
  regression suites. Benchmark: `benchmarks/chat-room-replies.ts`.
- Operations: focused package scripts, CI native reply step, README, architecture,
  moderation, notifications, deployment runbook and default-off example setting.

## Limitations

There are no separate threads, mentions, editing, recursive quotes, dedicated
reply notifications or private-message replies. Historical context remains bounded;
a missing original can make its original-bound continuation unavailable, with
Return to latest still available. Recovery may briefly show an unavailable quote
until current authority confirms it. Realtime still has the repository's existing
single-replica operational constraints. Local/CI qualification does not establish
production deployment, resource capacity or successful operator rollout.

## Final validation results

All commands below completed against owned disposable fixtures on 21 December
2026. Reported test counts are Node test-runner totals; aggregate browser suites
contain multiple named functional scenarios. Subset runs are not added again to
the full-suite totals. No listed run skipped or cancelled tests.

| Command / qualification | Result |
| --- | --- |
| npm run chat:test:replies | 28/28 |
| npm test (includes chat, content and search unit suites) | 3247/3247 |
| npm run chat:test:db (includes search/content and replies) | 655/655 |
| npm run chat:test:replies:db | 39/39 |
| Read-only native deployment preflight and negative fixtures | 87/87 |
| npm run deploy:manifest (guarded isolated generation) | exit 0 |
| npm run deploy:typecheck | exit 0 |
| npm run messaging:typecheck | exit 0 |
| npm run realtime:typecheck | exit 0 |
| npm run realtime:client:typecheck | exit 0 |
| npm run perf:typecheck | exit 0 |
| npm run realtime:build | exit 0 |
| npm run chat:typecheck | exit 0 |
| npm run lint | exit 0 |
| npm run build | exit 0 |
| npm run chat:test:replies:browser | 19/19 |
| npm run chat:test:messages | 9/9 |
| npm run chat:test:reliability (aggregate scenario suite) | 1/1 |
| npm run chat:test:moderation | 21/21 |
| npm run chat:test:safeguarding (aggregate scenario suite) | 1/1 |
| npm run chat:test:search:browser | 19/19 |
| npm run perf:chat-replies | exit 0 |
| git diff --check | exit 0 |

The full `npm test` glob includes the `chat:test`, `chat:test:content` and
`chat:test:search` file sets. The full chat database glob includes their native
counterparts and the new reply qualification. Those identical expensive subsets
were not unnecessarily repeated after passing; affected navigation checks were
rerun after the final client corrections. Final browser scenarios use real Better
Auth sessions, production Next builds, native Chromium and existing realtime.
Screenshots cover desktop, 320px and 390px, with reduced motion and visible focus.
The peer is connected before the reply is sent; its existing workspace receives
the authorised quote once without a reload or a new feature-specific connection.

Early failures were investigated and retained, not suppressed: fixture authority
and expiry mistakes were corrected; the new migration expanded the protected
function inventory; the initial projection plan was replaced after a full-history
scan was observed; stable message identity and mobile history space corrected menu
and layout failures. A real cancelled-body negative control rejected the earlier
build. It led to workspace operation ownership, newer-composer focus ownership and
the Resume live reading propagation correction. The fixture now waits for a
rendered authorised latest window, respecting legitimate coalescing. An existing
unread latency gate failed during an early overlapping build/unit run; the final
sequential database run passed its unchanged threshold with zero starved tabs.

Each run has immutable command, timing, exit-code, source-fingerprint and log
evidence under `dist/ts-chat-021/` and its validation ledger. Exact-head GitHub
Actions application/database job results are recorded separately in the draft PR
and delivery report; this handover does not claim CI from an earlier commit.
The feature branch is `feature/ts-chat-021-message-replies`, based on reviewed
main commit `76270019e69690efbca5231c494959892bdbda00`. Delivery does not merge main.

## Resource cleanup

The final read-only audit found zero owned schemas, user relations, temporary
roles, other client backends, prepared transactions or replication slots across
all three disposable databases. Every audit connection closed. Native browser
shutdown evidence records zero sockets, transports, pool clients, subscriptions,
room/typing state and retained notification resources. The exact owned
`tutorseekers-ts-chat-021-test` container, its one exclusive anonymous volume and
private credential configuration were removed after validation. Ports
64870, 64804, 64805 were rebound successfully. The 5 pre-existing containers
and 4 pre-existing volumes were preserved; no developer database was reset.
See ignored `cleanup-database-audit-proof.json` and `cleanup-environment-proof.json`
for the actual guarded audit and removal evidence.
