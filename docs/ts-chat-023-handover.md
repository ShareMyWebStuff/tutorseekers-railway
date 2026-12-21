# TS-CHAT-023 | Pinned messages and room announcements

A manager can highlight an existing group message from its action menu.
Participants see a compact disclosure above history only when at least one pin
is visible. The same menu and the expanded list support unpinning. Each card
links to the original through the existing authorised search context window.
The original stays in chronological order. No new message or alert is created.

## Access and safeguarding

| Actor | Read pins | Change pins |
| --- | --- | --- |
| Tutor owner | Ordinary history rules | Active room with current management, read and posting permission |
| Other tutor or room moderator | Ordinary history rules | No management by role or moderation assignment alone |
| Student or parent/guardian | Ordinary history rules | No |
| Platform administrator managing a platform room | Purpose-limited review of eligible current pins and recent previews | Exact selected action in an active, unexpired, non-supervised platform room |
| Platform administrator inspecting moderation evidence | Existing audited case evidence | Only the exact inspected message of an accessible, unprotected case in an eligible active room |
| Signed out, invalid session, excluded participant or nonmember | No member projection | No member actions |

### TS-CHAT-023A administrative review (CHAT-R49)

Open **Admin > Chat rooms > Manage** on a platform room. Select **Review
messages to manage pins** to confirm the displayed purpose. The administration
page itself contains no participant previews. The explicit request records the
administrator, room, time and fixed `platform_pin_review` purpose in the
append-only room audit before returning any content. No free text, credentials,
previews or tokens enter the audit. A failed audit prevents disclosure.

The selection window contains up to 20 active pins plus the latest ten room
messages from the past 24 hours, deduplicated. Filtering happens after the
limit, so exclusions never backfill older history. There is no query, cursor,
message ID lookup or membership grant. Each eligible choice shows a date,
pin state and plain-text preview of up to 160 code points. Removed messages,
bilateral blocks and **all** moderation cases are excluded, including while
moderation is disabled. Review excludes tutor-owned and supervised rooms.

A selection expires within two minutes or at room expiry, whichever comes
first. Authenticated encryption binds the account, session, room, platform
operation, room version, message, intended action and pin revision fence.
The server reloads current authority, checks expiry and verifies content
eligibility inside the canonical room write transaction. A message newly
associated with a case immediately fails that check. The existing command
handles capacity, idempotency, mutation audit and realtime delivery. A
successful command closes the review. Another review requires a new audit.

Ordinary history explicitly excludes administrators. The existing inspection
flow provides a separate capability bound to the admin, session, room, case,
case revision and moderation revision. The server reloads the case, investigator
authority and room under lock. Administrators cannot use that token as a
member or list other pins. Protected cases and supervised rooms confer no
such capability. The case workflow requires moderation to be enabled.

The web repository checks current session and account, admission, restrictions,
room lifecycle, expiry, owner eligibility, audience and bilateral blocks. Its
history projection uses the original message sequence boundary. Hidden and
removed originals are omitted entirely, including IDs, names, timestamps and
counts. The card uses the message date and a 160-code-point, whitespace-normalised
plain-text preview. Mentions retain the neutral stored placeholder. No structured
mention credentials, expanded names, parent quotes or navigation cursors are
copied into a card. An individual block changes that reader's projection only.
Locked and archived rooms follow their existing read rules. Suspended rooms
and expired access fail closed.

## Storage and concurrency

Migration `039_chat_room_message_pins.sql` adds `chat_room_message_pin`.
Its primary key is the room and message pair. A composite foreign key ties the
message to that room. The referencing identity uses the existing retained
messaging identity. No content or display name is stored. A partial active
index orders by descending pin creation time, then descending message UUID.
The unique room and revision index supports a bounded next-revision lookup.

The existing transaction locks accounts in canonical order and takes the
room lock before the target check, capacity check and transition. A writer
holds the exclusive lock through commit. A list reads under a shared room
lock. An opaque revision records the next position seen by a manager.
Duplicate desired states are no-ops. A different state is rejected if the
target already changed at or after that position. Other messages can change
independently. Inactive rows preserve this protection across unpin and repin.
Storage is bounded by one row per ever-pinned message plus the append-only
audit trail. The application enforces the configured limit for all writers.
Direct owner SQL is outside that application contract.

Audit records use `message_pinned`, `message_unpinned` or `pin_retired`
with the room, actor or system attribution, original message reference and timestamp.
An invoker trigger retires a live pin in the same transaction as removal,
even while creation is disabled. It reads the moderation actor from the
existing action. Restoration leaves the pin inactive. Audit or publication
failure aborts the write. No new notification, cursor or message write is
part of a pin command.

## HTTP and realtime

| Request | Contract |
| --- | --- |
| `POST /api/admin/chat-rooms/[roomId]/pins` | Audited review. Requires exactly `purpose` set to `platform_pin_review` and the administration scope. Uses `admin-read`. |
| `PATCH /api/admin/chat-rooms/[roomId]/pins` | Requires only the opaque `selection` and the administration scope. Uses `admin-write`. |
| `GET /api/chat-rooms/[roomId]/pins` | Private, no-store. Returns `ok` and `pins.items` containing only `id`, `displayName`, `preview` and `createdAt`. An eligible manager also gets `pins.revision`. |
| `POST /api/chat-rooms/[roomId]/pins` | JSON `messageId`, desired boolean `pinned` and opaque `revision`. Returns `ok` and `changed`. Capacity returns HTTP 409 with `PIN_LIMIT` and `maximum`. |
| `POST /api/chat-rooms/moderation/cases/[caseId]/pin` | Uses existing authenticated moderation headers, evidence `revision` and boolean `pinned`. Returns `ok` and `maximum`, null on success or the configured limit if full. Inspect again for a fresh capability. |

Member requests use `X-Chat-Context`. Existing trusted-origin, JSON, input,
session, rate and error controls apply. Ordinary errors include invalid input
400, authentication 401, origin or posting refusal 403, unavailable target
404, stale context 409, throttling 429 and temporary failure 503. The server
derives identity and rejects extra client fields. Capacity never evicts
another pin or identifies hidden messages.

PostgreSQL delivers the internal `chat.room.pins_changed` notification on
commit. The bounded dispatcher coalesces by original ID. Realtime checks up
to 256 sessions per query against the original, history boundary, moderation,
blocks and room read policy. The final send checks the exact admission,
session, subscription, expiry and service health. Socket.IO sends only
`chat:room:pins-changed` with `version` 1, `roomId` and `subscriptionId`.
The dedicated path bypasses unread, group notification and typing processing.
Moderation uses the existing authorised moderation event.

The client registers before reading. It keeps one active request and one
pending refresh, coalesces hints for 150 ms and discards superseded responses.
Loss of the verified live source clears the projection. A new subscription
reads PostgreSQL again, including after a missed event or restart. Moderation
retires the visible projection and cancels old work before refreshing.
Navigation rechecks the original and pauses read progress. Pin controls
do not supply read evidence. Existing clients can ignore the new event.

### Recovery and throttling (CHAT-R50 and CHAT-R51)

Both surfaces retire protected projections and capabilities on 401, 403 or
404 before consuming a response body. A 401 invokes session recovery.
Participant authority and stale-revision failures require a fresh read.
Administrators must explicitly review again. Capacity conflicts keep authorised
content visible. Each request checks ownership after fetch and body decoding.
A stopped or superseded request cannot restore state. Failure never triggers
automatic mutation replay. Pin-only recovery leaves composer state untouched.

Read and send deadlines are independent and follow the server lanes
(`message-read` and `message-send` for participants). Only deadlines keyed
by a session digest and surface survive reopening in tab session storage.
A bounded memory fallback covers storage failures. Retry hints use the shared
parser, bounded to 1 to 300 seconds with a five-second fallback. A later shorter
deadline cannot bring a request forward. Pending invalidations coalesce into
one read when permitted. No polling or new connection is involved.

## Configuration and Railway

Use the [deployment guide](chat-production-deployment.md#ts-chat-023-room-message-pins)
for exact column grants. Back up and rehearse, drain writes, apply migration
039 after 038, then 040 and 041. Apply the restricted grants and run preflight before resuming
moderation. The web role needs limited pin reads, inserts and updates, the
audit insert column and the existing report category update. Realtime needs
no access to the pin table. Deploy compatible realtime first and then web
with `CHAT_ROOM_PINS_ENABLED=false`. Refresh old clients before activation.
Set `CHAT_ROOM_MAX_PINNED_MESSAGES=5` consistently on all web instances.
Values 1 through 20 are supported. Invalid values disable the feature.
Enable with `CHAT_ROOM_PINS_ENABLED=true`. A lower maximum preserves existing
pins and prevents additions until the count falls below it. Roll back by
disabling on every web instance, refreshing clients and retaining grants,
migration, trigger and data. No production changes were made.

## Measurements

Node 24.10.0 and disposable loopback PostGIS 17 ran the production queries
against 1,001 members, 10,000 messages, 20 active and 9,980 retired pins.
The median of 11 complete authorised reads was 25.13 ms with concurrent
validation. A separate run measured 15.90 ms. `EXPLAIN (ANALYZE, BUFFERS)`
showed an index-only lookup on `chat_room_active_pins_idx` (0.047 ms),
a bitmap heap read for 20 retained messages (0.196 ms), and indexed
projection through `chat_room_message_id_room_unique` (0.340 ms). These
are local observations. Tests enforce the plan shape without a latency gate.
History rendering uses an in-memory set of at most 20 visible IDs.

## TS-CHAT-023B — Safeguarding Pin Retirement

### CHAT-R52

On `7f8992b` the platform regression test reproduced a protected case and
an active pin on the same original. Both administrative paths correctly
excluded that message. The removal trigger only watched the message removal
marker, so protection alone left the prominent placement and capacity slot.

Migration `041_chat_room_protected_pin_retirement.sql` extends the existing
invoker function. A case trigger runs after inserts and updates. It sees the
final `protected` value after the database guard derives it from a category
or escalation status. This covers new protected reports, upgrades to ordinary
cases, manual escalation, report-driven reopening and direct protection
updates. No separate automatic escalation service is required. Routine
unprotected reports keep pins and evidence controls intact. Protection is
sticky in the current case model.

### Transactions, evidence and privacy

Room writes use the existing account, session and room lock order at
`READ COMMITTED`. Both database guards reassert the room lock with `NOWAIT`
to reject conflicting out-of-order SQL writers. They reject fixed transaction
snapshots that could miss a committed change on the other table. The shared
target lookup checks the current case again inside the mutation transaction.
The database also rejects inserts and reactivations for protected messages.
An old selection, revision or delayed request cannot repin the original.

Only a matching active row transitions to inactive. The winner advances
the room revision and immediately frees the capacity slot on commit.
Removal retains its moderation action actor. Protection records a single
`pin_retired` with system attribution and the internal source `case_protection`.
Ordinary management projections omit that source and no reporter is named.
An audit error rolls back the entire operation. Original content, author,
timestamps, history and case evidence remain subject to existing policies.

PostgreSQL queues one `chat.room.pins_changed` for an effective protection
retirement. Rollback discards it. Realtime checks visibility of the original,
admission, blocks and session authority, independently of pin eligibility.
The usual browser hint contains version, room and subscription only. No case,
reporter, reason, message content or message ID reaches participants in this
hint. There is no message send, unread movement, mention replay or notification.
During a read cooldown a hint conceals the whole projection immediately.
A throttled reconciliation also clears obsolete placement. Pending hints share
a trailing authorised read. There is no new connection, polling or mutation replay.

### Deployment and recovery

Apply 041 after 040 with writers drained, even if creation is disabled.
The migration joins active pins to the unique case message key. A
transaction-local work list in the application schema runs the same trigger
in room and message order, then is dropped before commit. Cases never need
a synthetic update. Rehearse lock duration and notification volume on a
disposable copy before rollout. Existing restricted grants suffice. Run
deployment preflight with the regenerated catalog. Retain 041 on rollback.
Disabling the feature, reconnecting, restoring a message, resolving a case
or reopening it never restores a retired pin. A future eligible pin always
requires a new explicit command. See the [deployment guide](chat-production-deployment.md#ts-chat-023-room-message-pins).

### Regression coverage

The existing `chat:test:pins:db` glob includes the protection suite in
`database-and-smoke`. Independent transactions queue behind an observed
PostgreSQL room lock to exercise both pin/report orders, two reports,
manual unpin and competing removal. If removal wins, reporting an already
removed original is refused. If protection wins, the investigator must review
the new case revision before removal. A notification barrier checks rollback
and duplicate delivery. Other checks cover the populated 040 upgrade,
restricted writer, audit failure, stale capabilities, disabled feature and
cooldown. Chromium checks withdrawal, reconnect and composer preservation.

### TS-CHAT-023B validation

Local validation used Node 24.10.0, disposable PostGIS 17 and Chromium 157.
Database workloads and browser suites ran serially. Counts overlap.

| Check | Result |
| --- | --- |
| `npm run chat:test:pins`, `:db` and `:browser` | 17, 26 and 6 passed |
| Moderation, visibility, realtime and safeguarding integration | 64 passed |
| Restricted reply authority and lifecycle audit integration | 28 passed |
| Migration qualification | 5 passed, including all 30 functions checked for invoker security, restricted execution and search path |
| Deployment preflight | 92 passed, including both missing-trigger fixtures |
| Moderation, safeguarding, safeguarding alerts and notifications browser suites | 21, 1, 1 and 16 passed |
| `npm test` | 3,330 passed, zero skipped |
| Chat, messaging, realtime, realtime client, deployment and performance type checks | Passed |
| Lint, web and realtime builds, Git whitespace checks | Passed |

The first preflight attempt exceeded its 90-second limit during concurrent
unit testing. It passed in isolation in 52.6 seconds with the original limit.
Two fixture schemas from the cancelled run were verified against their owner
markers and removed. Final checks found no leftover fixture schemas, roles or
clients across the three databases. The disposable container, volume and
credentials were removed. Production data and deployment remain untouched.

## TS-CHAT-023A validation

Node 24.10.0, Chromium 157 and disposable loopback PostGIS 17. Counts
include parent tests and overlap with the full suite.

| Check | Result |
| --- | --- |
| `npm run chat:test:pins` | 16 passed, including immediate retirement and deterministic 29,999 ms and 30,000 ms boundaries |
| `npm run chat:test:pins:db` | 15 passed, including concurrent selections, audit rollback, expiry, revocation, moderation and HTTP boundaries |
| `npm run chat:test:pins:browser` | 5 passed in isolation, including the admin workflow with moderation disabled and realtime delivery without alerts |
| `npm run chat:test:admin` and `npm run chat:test:moderation` | 17 and 21 passed |
| `npm run chat:test:safeguarding` and `npm run chat:test:notifications` | 1 and 16 passed |
| Migration, deployment preflight and admin management integration suites | 114 passed |
| `npm test` | 3,329 passed, zero skipped |
| `npm run lint`, `npm run build`, `npm run realtime:build` | Passed |
| `chat:typecheck`, `messaging:typecheck`, `realtime:typecheck`, `realtime:client:typecheck`, `deploy:typecheck` and `perf:typecheck` | All passed |

The first combined browser run saw an unexpected unread reset in the tutor
test while the 10,000-message database workload ran in another schema.
Both schemas share the database notification channel. The pin handler
bypasses unread dispatch. The same browser suite passed with the load
fixture stopped and the assertion unchanged. Run these two suites serially
when they share a database. The admin scenario passed in both runs.

Preflight uses the regenerated deployment catalog for migration 040.
The event check previously had no inspection purpose for ordinary messages.
The existing append-only privileges suffice. No new configuration is required.
Cleanup verified zero leftover schemas, temporary roles or active clients
in all three test databases, then removed the disposable container, its
anonymous volume and the temporary credentials.

## Original TS-CHAT-023 validation

Local runs used disposable loopback databases and Chromium 157. Test counts
include parent tests where reported by Node. The rows overlap and should
not be summed.

| Check | Result |
| --- | --- |
| `npm run chat:test:pins` | 5 passed |
| `npm run chat:test:pins:db` | 10 passed |
| `npm run chat:test:pins:browser` | 4 passed |
| `npm run chat:test:messages` | 9 passed |
| `npm run chat:test:live` | 12 passed |
| `npm run chat:test:moderation` | 21 passed |
| `npm run chat:test:notifications` | 16 passed |
| `npm run chat:test:unread` | 20 passed |
| `npm run chat:test:search`, plus `:db` and `:browser` | 71, 33 and 19 passed |
| `npm run chat:test:replies`, plus `:db` and `:browser` | 73, 39 and 25 passed |
| `npm run chat:test:mentions`, plus `:db` and `:browser` | 19, 12 and 17 passed |
| Migration and deployment preflight integration tests | 95 passed |
| Restricted reply authority, moderation, visibility and realtime integration tests | 73 passed |
| Unread, navigation and reconciliation integration tests | 44 passed |
| `npm test` | 3,318 passed, zero skipped |
| `npm run lint`, `npm run build` and `npm run realtime:build` | Passed |
| `npm run chat:typecheck`, `npm run messaging:typecheck`, `npm run deploy:typecheck` | Passed |
| `npm run realtime:typecheck`, `npm run realtime:client:typecheck` and `npm run perf:typecheck` | Passed |

The capacity race started with four pins. Five competing targets produced
one successful transition and four capacity errors. The native restricted
writer exercised pin, unpin, repin, report, moderation retirement and audit.
That test exposed a missing category update grant in the prior moderation
inventory. The corrected preflight checks this and the new pin privileges.

The pin browser run covers 320, 375, 768, 1280 and 1920 pixel widths. It
caught composer clipping with a long selected reply and mention on mobile.
The corrected layout limits the expanded list and reply height. The fixture
uses authenticated peers and sets known read positions before navigation
and account replacement. Two shutdown samples each ended with zero sockets,
subscriptions, pending dispatches, listener and pool connections.
The original live test completed all scenarios but rejected a previously
unrecognised mention reset. The fixture now validates both reset and pin
events against the exact content-free schema and checks that ordinary room
activity emits zero pin hints. The full live rerun passed.
Final cleanup found zero fixture schemas, temporary roles and extra clients
in the three disposable databases. The owned container, anonymous volume
and temporary credentials were removed. All pre-existing resources remained.

## Limitations and manual acceptance

The participant pin interface requires a verified live subscription.
An unavailable read offers a retry. The bounded administrative review is a
snapshot. It does not subscribe administrators to participant events. Server
checks apply again at mutation, including after removal. Sign-off on production
grants, real device accessibility and deployment remains an operator task.

- [ ] Check the default disabled state and confirm no pin requests.
- [ ] Enable for fictional accounts. Use keyboard and touch to pin, expand,
  navigate, return and unpin through both controls.
- [ ] Fill the configured limit and confirm accurate feedback and no eviction.
- [ ] Verify a new joiner and a blocked reader receive no hidden card or hint.
- [ ] Verify a student cannot mutate and an unrelated tutor cannot manage.
- [ ] Review platform pins with moderation disabled. Confirm audit entries,
  expiry, pin and unpin, and the absence of controls in tutor-owned rooms.
- [ ] Inspect an eligible case as admin. Confirm protected evidence has no action.
- [ ] Remove and restore an original, reconnect and verify it stays unpinned.
- [ ] Check a long URL, multiline text, emoji, reply and mention. Confirm focus,
  draft, unread position and composer visibility with a screen reader and
  reduced motion across mobile and desktop.
- [ ] Disable and re-enable, checking stored pins and subsequent moderation.
