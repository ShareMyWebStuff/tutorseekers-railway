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
| Platform administrator | Existing audited case evidence only | Only the exact inspected message of an accessible, unprotected case in an eligible active room |
| Signed out, invalid session, excluded participant or nonmember | No member projection | No member actions |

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
with the room, actor identity, original message reference and timestamp.
An invoker trigger retires a live pin in the same transaction as removal,
even while creation is disabled. It reads the moderation actor from the
existing action. Restoration leaves the pin inactive. Audit or publication
failure aborts the write. No new notification, cursor or message write is
part of a pin command.

## HTTP and realtime

| Request | Contract |
| --- | --- |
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
do not supply read evidence. No additional connection, polling or local
storage is used. Existing clients can ignore the new event.

## Configuration and Railway

Use the [deployment guide](chat-production-deployment.md#ts-chat-023-room-message-pins)
for exact column grants. Back up and rehearse, drain writes, apply migration
039 after 038, apply the restricted grants and run preflight before resuming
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

## Validation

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
An unavailable read offers a retry. An administrator without authorised case
evidence cannot browse the room to select a message. Sign-off on production
grants, real device accessibility and deployment remains an operator task.

- [ ] Check the default disabled state and confirm no pin requests.
- [ ] Enable for fictional accounts. Use keyboard and touch to pin, expand,
  navigate, return and unpin through both controls.
- [ ] Fill the configured limit and confirm accurate feedback and no eviction.
- [ ] Verify a new joiner and a blocked reader receive no hidden card or hint.
- [ ] Verify a student cannot mutate and an unrelated tutor cannot manage.
- [ ] Inspect an eligible case as admin. Confirm protected evidence has no action.
- [ ] Remove and restore an original, reconnect and verify it stays unpinned.
- [ ] Check a long URL, multiline text, emoji, reply and mention. Confirm focus,
  draft, unread position and composer visibility with a screen reader and
  reduced motion across mobile and desktop.
- [ ] Disable and re-enable, checking stored pins and subsequent moderation.
