# TS-CHAT-026 · Message editing and edit history

## Using the feature

In a group conversation, open **Message actions** on your own eligible message
and choose **Edit message**. The dialog keeps the original position, unsent
composer text, reply selection and mention state separate. Enter inserts a
line break. Ctrl+Enter, Cmd+Enter or **Save changes** submits the replacement.
Escape and **Cancel** return focus to the menu trigger. An edited message
retains its creation time and shows **Edited**. **View edit history** opens the
author's private, chronological list with the original, acceptance times and
current version. There is no restoration action or direct-message change.

A conflicting edit leaves the local text available while access permits.
Review the new current text, choose **Keep my draft and review**, then
explicitly save again. A failed or uncertain request can be retried with
the same operation ID. Changing the text or accepted base starts another
operation. A lost authority or session retires the private dialog.

## Who can do what

| Current authority | Edit | Author history | Investigation |
| --- | --- | --- | --- |
| Eligible original author, same active admission | Within the original window and allowance, with posting rights | Readable, edited, unprotected messages | No special rights |
| Read-only member, including a muted author | No | Own only under the same reading rules | No special rights |
| Other participant, tutor or owner | No edits to another person's text | No | Existing case access permits current content only |
| Case-authorised platform investigator | No impersonation | No participant bypass | Explicit, reasoned inspection, recorded in the case audit |
| Active report or investigation | Frozen | Own only while readable and unprotected | Case policy applies |
| Protected or removed content | No | No | Authorised investigation remains possible |
| Former admission, suspended room, expired session, ineligible account | No | No participant access | Independent current case and account checks apply |

The existing authenticated transaction locks account and profile rows in
canonical order, identity, session, room and membership. It revalidates the
session before commit. Both the room context and original message must match
the actor's continuous admission, including joined time and history floor.
The shared policy verifies age, messaging eligibility, bans, tutor verification,
owner eligibility, room status, expiry, restrictions and posting rules.
Editing uses the room write lock and the account content advisory lock.
Role, admission, moderation, report and edit changes invalidate older mutation
authority. No client timestamp or author field participates in the decision.

## Persistence and evidence

Migration `045_chat_room_message_edits.sql` preserves the original
`chat_room_message` as revision zero. Revisions use the primary key
`("messageId",revision)`, a composite message/room reference, retained actor
identity, unique actor/operation key, accepted text and spans, and a database
timestamp. There are no cascading evidence deletes. A trigger rejects changes
to historical rows, out-of-order appends, mismatched authors, invalid mention
retention and unavailable targets. The supported hard bounds are 20 edits
and 60 minutes. The service checks the configured deadline after waiting for
locks, during INSERT and against the actual database acceptance timestamp.
The original creation time never moves.

The send replay check still compares the immutable original content, spans,
reply target and client message ID. A valid retry returns the latest visible
version. Reusing the ID for incompatible content fails. Edit IDs occupy an
independent namespace. Duplicate accepted edits acknowledge without writing.
Unchanged normalised text consumes only the request budget. Successful edits
share send content validation, contact/link/phrase controls and spam allowances.
Spam metadata now has one expiring row per message and revision. Cleanup locks
and deletes only the chosen pairs, including under concurrent maintenance.

Reports carry `messageRevision`. An omitted value means revision zero for
compatibility. The report dialog tracks the version first displayed. Both the
repository under the exclusive room lock and the database guard reject stale
targets. A previously acknowledged identical report can still replay. A
conflict requires reviewing the current message before reopening the report.
The existing case is reused. Protection blocks further participant changes
and author history. Restoration never restarts the edit window.

The existing audited case inspection returns original evidence to a permitted
platform investigator, plus versions marked **Reported** and **Current** when
edited. The separately audited reporter details identify each report's exact
version. Ordinary room management conveys no revision history. Historical
mention markers are anonymous. No historical body enters a generic audit log,
ordinary history page, search response or socket event.

## HTTP and configuration

The web service defaults to disabled. Set `CHAT_MESSAGE_EDITING_ENABLED=true`
and explicitly supply `CHAT_MESSAGE_EDIT_WINDOW_MINUTES=15` (1–60),
`CHAT_MESSAGE_EDIT_MAX_REVISIONS=5` (1–20) and
`CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE=20` (1–120). Missing or malformed enabled
settings fail closed. Disabling hides both participant actions and rejects
their requests. Current versions, edited indicators and audited evidence
continue to work, including after reducing the configured limits.

Both routes use the existing origin check, session, `X-Chat-Context`, bounded
JSON reader, strict field allowlists and no-store responses. The base path is
`/api/chat-rooms/[roomId]/messages/[messageId]`.

| Operation | Request | Success |
| --- | --- | --- |
| `POST /edit` | `body`, opaque `revision` from `editToken` and UUID `clientEditId` | `ok`, `changed` and `idempotent`, followed by authorised reconciliation |
| `POST /history` | Empty object | `items` with revision, body and acceptedAt, up to 21 entries |
| `POST /reports` | Existing report plus displayed `messageRevision` | Existing private receipt |

The HMAC binds the authenticated session, identity, room, posting mode,
account role, admission and restrictions, message ID, edit number, moderation
and case revision. Two incompatible edits to one base cannot both append.
Edits send only text. The server derives mention offsets from retained
`@Participant` markers and rechecks the stored recipients. Keep all structured
occurrences in order or remove all. Ambiguous partial retention or a withdrawn
recipient requires removing the markers. Typing a new marker cannot create a
recipient. Edits never send mention notifications.

Invalid input or rejected content returns 400. Authentication or origin failure
returns 401 or 403. Unavailable, protected, foreign and disabled targets give
generic 404 responses. Stale authority, incompatible retries, `EDIT_CONFLICT`,
`EDIT_WINDOW_EXPIRED` and `EDIT_LIMIT_REACHED` return 409. The independent
durable lanes are `edit-write` and `edit-history` (30 reads per minute).
Rate and spam cooldowns use 429 with Retry-After. Oversize requests use 413,
temporary failures 503. Evidence uses the existing moderation budgets.

## Current content and delivery

The bounded history, replay, retained window, selected reply, quote, pin,
platform pin, saved and search-context queries use the latest indexed revision
and fall back to the original. Removal takes precedence. One batch resolves
reply and mention metadata. Two GIN-backed search paths discard superseded
originals and non-current revisions before pagination or headline generation.
Each path tests up to 101 eligible candidates before switching to ordered
retrieval for common terms. Saved search works over the capped private
collection and preserves save time and order.

An accepted change publishes `chat.room.message_edited` transactionally.
There is no new sequence, read-cursor change, email, notification or unread event.
The existing listener batches message IDs and checks current room access,
history and bilateral blocks for connected users including the author, then
validates sessions. The socket carries only a generic `chat:content-changed`
version/reset hint. Saved pages receive a generic change for ordinary edits and a reset for
authority changes, regardless of whether a bookmark exists. No second connection, polling or per-recipient
query is needed. Queues use the existing 512-key cap and connected-session
slices. Protection uses the existing eligibility transition even with
reactions disabled.

The client coalesces hints, refreshes retained IDs and quoted targets, retires
pin previews and refreshes historical windows and submitted searches.
Reconnect uses ordinary subscription reconciliation. A late acknowledgement
contains no text to restore. Projection epochs and monotone edit and moderation
checks protect the current conversation. Open history is scoped to the
message revision and retired on withdrawal. No browser storage holds drafts
or historical versions from this feature.

## Deployment and rollback

Use the [Railway runbook and role grants](chat-production-deployment.md#group-message-editing-045).
Back up and drain writers, apply 045 after 044, grant web SELECT and only
specified INSERT columns, update the maintenance metadata grant, verify the
manifest and restricted logins, deploy cleanup and realtime then web with the
flag off. Enable after old readers are retired. Realtime must have no revision
table privileges. Roll back by disabling the web flag on compatible binaries.
An older reader could display obsolete originals. Preserve the migration,
evidence, report binding and compatible cleanup worker. No deployment is
part of this ticket.

## Original TS-CHAT-026 validation

Local checks used Node 24, headless Chromium and disposable loopback
PostgreSQL/PostGIS. Database fixtures and browser suites ran serially.
The counts below are for successful runs. Focused checks overlap the full
suite and should not be added to it.

| Check | Result |
| --- | --- |
| `npm test` | 3,421/3,421 |
| `npm run lint`, `build` and `realtime:build` | All passed |
| `npm run <area>:typecheck` for messaging, chat, deploy, realtime, realtime:client and perf | All six passed |
| `npm run realtime:test` and `realtime:test:db` | 856/856 and 98/98 |
| `npm run chat:test:edits`, `:edits:db` and `:edits:browser` | 4/4, 19/19 and 2/2 |
| `chat:test:` content, search, replies, mentions, pins, reactions, bookmarks | 38, 71, 73, 19, 17, 33, 52 passed respectively |
| Corresponding `:db` scripts | 11, 33, 39, 12, 26, 22, 19 passed respectively |
| Content maintenance corrections | 2/2 |
| Migration, message moderation, moderation realtime and live notifications | 62/62 |
| Deployment preflight | 102/102 |
| `chat:test:` messages, live, reliability, unread, notifications, moderation, safeguarding | 9, 12, 1, 20, 16, 21, 1 passed respectively |
| Bookmarks, search and replies `:browser` | 1/1, 19/19 and 25/25 |

All 127 tests in the eleven browser suites passed, including the edit suite.
The additional integration checks ran via `node --import tsx --test` against
the corresponding files under `tests/integration`. The edit database suite
includes a real lock wait over the deadline and the large fixture below.
Failures during development exposed stale listener counts, fixtures missing
migration 045 and incomplete restricted-role grants. The affected tests were
corrected and rerun, including the exact listener and cleanup assertions.
Only unrelated test files changed during the successful full unit, edit
database and edit browser runs. No test was skipped to resolve a failure.
Physical IME, high zoom and screen-reader checks remain manual.
Cleanup verified no residual fixture schemas, test roles or client sessions
in the three disposable databases. The test container, its anonymous volume
and temporary credentials were removed. Existing containers and volumes
were preserved.

## Performance

The disposable PostgreSQL/PostGIS fixture contained 1,002 members, 10,004
messages, 5,000 edited originals, 500 second revisions, a reply with a
mention, 5 pins, 1,000 saved references, a removed message and a protected
case. One additional edit exercised the production mutation. The test counts
round trips at the checked-out client, including transactions and authority
checks. These are single local samples, without latency gates. The separate
HTTP rate-budget transaction and network delivery are outside these timings.

| Operation | Elapsed ms | SQL calls |
| --- | ---: | ---: |
| Initial page before seeding revisions | 36.42 | 19 |
| Initial page after seeding revisions | 32.16 | 19 |
| Older page | 29.42 | 18 |
| Edit | 23.19 | 19 |
| Author history | 16.81 | 15 |
| Current message search | 28.82 | 19 |
| Saved search | 52.57 | 12 |
| Pin previews | 27.25 | 17 |
| Reconcile 100 retained IDs | 44.13 | 20 |

EXPLAIN ANALYZE compared the original page query shape with the revision-aware
query on the same machine. Both used the room sequence index. The latest
revision probe increased the page statement from 0.203 ms and 60 shared
buffer hits to 0.390 ms and 209 hits. It adds an indexed lookup per bounded
row without another application round trip. A single latest lookup used the
revision primary key in 0.028 ms. A rare replacement term used both full-text
GIN indexes and the revision key in 2.076 ms. Saved search evaluates current
text across a bounded private set and had the highest observed end-to-end
repository time. These timings describe this fixture only.

## TS-CHAT-026A · Editing reliability and realtime recovery

The corrections below follow the review of `3028a50`. No migration, new
service, environment variable, database query per message or socket is needed.

### Historical navigation (CHAT-R60)

The old content handler aborted the context request before a window existed.
The search controller now distinguishes the user's navigation from the
background request using the same single request slot. A content hint during
a context read leaves it in flight and marks the retained window for one
authority check. A burst does not allocate an event queue. Submitted searches
reuse their submitted criteria. The live scheduler still coalesces initial
hints over 100 ms and spaces subsequent starts by 2,100 ms.

An edit changes bookmark previews without revoking saved access. It now sends
a normal bookmark change. Policy changes retain the generic reset and
synchronously withdraw the saved window. A reset during a pending read
fences its result and requests one fresh saved context, including `saved:true`
and the latest cursor. This does not increment the focus revision or move a
reader back to the original position. A user choosing a different message or
returning to latest retires the saved intent. An obsolete completion cannot
release another request's busy state. Read progress stays suspended until
explicitly resumed. A 429 preserves the cooldown and exposes an explicit
recovery action. Reconnect requires fresh HTTP authority.

### Draft ownership (CHAT-R61)

The workspace owns a single editor outside the replaceable message rows.
Its key binds the user, session, room, admission context, message and mode.
The expected edit token stays with the local draft. A generic protection
reset advances a workspace generation before rendering. Requests capture it
before fetch, so a response from an earlier check cannot re-authorise the
editor. The change uses the existing retained-message projections. No
message IDs, report details or room information were added to generic events.

The editor removes its controls and text from the DOM, aborts pending work
and holds the draft in component memory during the check. Open history closes
immediately. Only a matching current projection with editing rights can show
the draft again. A different version requires explicit conflict review.
A removed, protected or ineligible message, lost posting rights, changed
identity or admission, or retired workspace destroys the editor. Temporary
checks can leave the draft concealed. The user can cancel without submitting.
No draft is persisted and no mutation is replayed automatically.

### Time contract (CHAT-R62)

Authorised HTTP message projections carrying `editToken` now include
`editServerNow`, an ISO UTC timestamp from the database policy check,
bounded below by the database creation time for a just-inserted message.
The original `editUntil` is unchanged. Non-authors receive neither field.
The browser subtracts the timestamps and anchors the difference at the
monotonic request start, charging network, decoding and rendering time.
It rounds down by one millisecond. Missing or malformed timing cannot enable
editing. A symbol on the local projection carries the deadline through object
copies. Rendering or reopening does not restart the lifetime.

Only an open action menu or editor subscribes to an expiry timer. The
workspace conceals on hide or freeze and requires revalidation on return.
A server `EDIT_WINDOW_EXPIRED` closes the operation, announces expiry and
requests reconciliation without another POST. Browser timing never replaces
the database check after locks. Conservative timing can remove the action
slightly early on slow connections. An older web response without the new
timestamp leaves the action unavailable until a current projection arrives.

### Measured request ownership

| Scenario | Observed behaviour |
| --- | --- |
| One hint at 100 ms during delayed saved navigation | 1 context read, 1 retained-window check, 0 cancellations |
| 100 hints during context, reply or page navigation | 1 context read and 1 trailing check |
| 100 bookmark resets during a saved read | 1 original read, 1 replacement with the same cursor and saved flag |
| Unrelated safeguarding in either room | 0 automatic edit submissions, recovery through the existing read |
| 100 resets before a live read in Strict Mode | 1 live read, 0 remaining listeners after unmount |
| 100 resets during a live read | 1 held read and 1 paced follow-up, 0 further reads after advancing 60 seconds |
| Expiry returned during an outstanding save | 1 POST, 0 automatic retries, announcement and disabled action |
| Explicit new navigation or return to latest | 1 abort, respectively 1 or 0 replacement contexts |
| Concurrent edits on the same revision | 2 attempts, 1 accepted revision and 1 conflict |

The controlled reproduction passed at 15 ms on the reviewed baseline and
failed at 300, 500, 2,200 and 7,400 ms. All five now pass. Controlled time
covers a matching device clock, offsets of ±24 hours, changes in both
directions, late decoding, reopening, timer disposal and resume. Real
Chromium sessions cover delayed saved context, a second room, unrelated
edits, protected drafts and history, a concurrent revision during the
authority check and independent composer text. The browser test injects
the expired response to control its timing. The database suite separately
waits across the real deadline with the lock held.

### Corrective validation

The final local runs used the same application and test sources throughout.
All commands exited successfully, with no failed, skipped or cancelled tests.
The focused unit counts overlap the full suite.

| Local checks | Results |
| --- | --- |
| `npm test` | 3,455/3,455 |
| `npm run chat:test:` edits, search, bookmarks, replies, mentions, pins, reactions | 12, 94, 52, 73, 19, 17, 33 passed respectively |
| Live client and moderation client unit files | 28/28 |
| Editing, search, bookmarks and replies `:db` scripts | 19, 33, 19 and 39 passed, 110 total |
| Editing, live, reliability, search, bookmarks, moderation, safeguarding, unread and notifications browser suites | 5, 12, 1, 19, 1, 21, 1, 20 and 16 passed, 96 total |
| Lint, messaging, chat, deploy, realtime, realtime client and performance typechecks, application and realtime builds | Passed |

The first browser run used the earlier production bundle and exposed a
fixture that only changed the fragment in an already mounted room. The
test now follows the saved collection into the room. After rebuilding, the
modal correctly hid background controls from accessibility queries. The
composer assertion reads the underlying textarea while the editor is open.
The test still verifies the exact unsent text. Isolated PostGIS fixtures
ran serially. Cleanup verified no leftover schemas, temporary roles or client
sessions and removed the disposable container, volume and credentials.

Actual operating-system suspension and physical device clock changes were
simulated. The existing policy of retiring private UI on loss of session,
subscription or foreground authority can discard an unsaved draft. An
authorisation failure takes precedence over recovery.

## TS-CHAT-026B · Temporary draft recovery and historical cursor expiry

At `bbd7f9c`, a saved-context check that ended with HTTP 429 or 503
changed the edit presentation from checking to withdrawn. A separate
reproduction sent the same earlier-page cursor on navigation, reset and
manual retry. All three requests still required saved access.

### Concealed edits (CHAT-R63)

The controller now reports whether access is being checked, verified,
temporarily unavailable, rate limited or withdrawn. A finished request
alone cannot establish loss of access. During a check or a temporary
failure the mounted editor holds one draft and its expected revision in
memory. The workspace binds the selection to the user, session, room,
admission context and message. It removes the editor controls and text
from the DOM and accessibility tree and closes protected history. The
original server-relative editing deadline continues to run.

Network errors, timeouts, unreadable successful responses and temporary
server errors leave **Check editing access** and **Cancel edit** available.
A 429 also disables retry until the existing bounded `Retry-After` timer
releases it. The timer sends no request. Retrying reads current authority
with the authenticated session and original room context. A fresh projection
for the same message must grant editing rights before the editor and its
focus return. A new revision displays the current body and blocks saving
until the author resolves the conflict. Recovery never submits the draft.

Cancellation, deadline expiry while concealed, confirmed denial, loss of
posting rights, removal, protection, changed admission, session or workspace
retirement, and deliberate navigation retire the editor. Losing trusted
foreground or subscription state can still discard unsaved work. No draft
survives a page reload. Aborted reads and late responses cannot reopen an
editor, replace a newer selection or release another request's slot.

### Historical context (CHAT-R64)

`POST /api/chat-rooms/{roomId}/messages/search-context` can now return
HTTP 409 with `ok: false` and `error.code: "SEARCH_CONTEXT_CURSOR_EXPIRED"`.
The repository checks the authenticated workflow token, purpose, actor,
session, room, membership fence, visibility, target, direction, bounds and
cursor shape. It checks target access and any required active bookmark
before returning this error. Tampered tokens, changed authority, missing
targets and generic conflicts retain their separate rejection paths.
Search result pagination and the saved collection's `SAVED_CURSOR_EXPIRED`
contract are unchanged.

For earlier or later pages reached through search, replies or saved
messages, the controller deletes the rejected cursor before its one
automatic replacement request. The request keeps the target and any
`saved: true` requirement. Search criteria survive. Recovery keeps reading
paused, announces the refresh and centres the authorised window around
the target. The exact former page can be lost. If the replacement fails,
**Check message access** uses the corrected cursor-free position. A second
conflict cannot recursively trigger recovery. Explicit navigation or
returning to latest supersedes the request.

If the edited message falls outside the recovered page, the controller
checks that message separately through the existing authority endpoint.
The saved target alone cannot unlock its draft. Only the editor uses the
extra projection. Subsequent refreshes batch it with the retained IDs.
There is no per-message query loop, new permission, migration, polling,
socket, persistent storage, notification or change to mutation idempotency.

### Request counts

Counts exclude opening the editor and initial navigation. The controller
tests use deferred responses and controlled clocks. Each row describes a
separate run. A later invalidation of a newer snapshot can require another
check.

| Scenario | Observed requests |
| --- | --- |
| HTTP 429 | 1 failed read, 0 early or timer retries, 1 manual read |
| HTTP 503 | 1 failed read, 1 manual read |
| Authenticated expiry | 1 cursor request, 1 automatic cursor-free read |
| Failed replacement (429, 503 or 409) | 2 reads total before user action, 0 further automatic reads |
| Manual retry after failure | 1 additional read with no cursor and the original saved flag |
| Expiry, 503 and off-page edit | 3 context reads including manual retry, 1 independent check of the edited ID, 0 automatic edits |
| 100 invalidations | 1 context read and 1 trailing authority check for ordinary hints. 100 saved resets during a rejected cursor request were covered by its 1 replacement. During temporary failure 100 resets triggered 0 reads. |

### Verification

The authenticated Chromium scenarios followed a private bookmark into
historical navigation. A real report in another room invalidated access.
The browser tests injected HTTP 429 and 503 and checked textarea values,
DOM text and the accessibility snapshot while concealed. Recovery restored
the exact multiline Unicode draft, spacing and focus. The separate composer
and database read cursor stayed unchanged. Cancellation and subsequent
safeguarding of the original both removed the draft.

The combined case used an earlier page and the real API. The fixture
reissued the authenticated cursor with elapsed expiry using the test
session and workflow codec, avoiding a ten-minute wait. After the 409
and a simulated 503, a separate device edit changed the revision.
**Check message access** recovered a page without the edited message.
Its independent projection showed the new version in the editor and
blocked saving while preserving the unsent text. The browser issued
zero edit requests. Notification workers were disabled in this fixture.
Notification delivery is tested separately.

| Local verification | Result |
| --- | --- |
| `npm test` | 3,497 passed |
| Editing, search, bookmarks and replies unit scripts | 35, 113, 52 and 73 passed (overlap with the full suite) |
| Editing, search and bookmarks integration scripts | 20, 33 and 19 passed on disposable PostGIS databases |
| Lint, messaging, chat, deploy, realtime, realtime client and performance typechecks | Passed |
| Application and realtime builds | Passed |
| Browser suites for editing, live, reliability, search, bookmarks, moderation, safeguarding, unread and notifications | 10, 12, 1, 19, 1, 21, 1, 20 and 16 passed (101 total) |

All 26 requested commands exited successfully on the same runtime and
test sources. No tests were skipped. Database and browser suites ran
serially. The cleanup audit found no fixture schemas, temporary roles or
client sessions across the three test databases. The disposable container,
anonymous volume and private fixture credentials were removed.

## TS-CHAT-026C · Authority status and cooldowns (CHAT-R65)

At `5bf0a9a`, the shared transport decoded JSON first. A blank or
unexpected body turned a denied or rate-limited authority read into a
temporary failure. The new tests reproduced all 21 nonstandard combinations
of HTTP 401, 403 and 429 on the reviewed version.

Only the read-only `/messages/authority` path classifies those statuses
before decoding. A 401 or 403 retires the editor and navigation position
and invokes the existing room denial handler. A 429 keeps the draft hidden
and uses `roomRetryAfterMs` (1–300 seconds, 5-second fallback). An allowed
ID with a missing message projection cannot authorise editing. The user
can retry that incomplete read. No proxy text is shown.

Both authority and send use POST. Sends still require a trusted error
envelope to establish rejection, including posting restrictions. Ambiguous
responses preserve the text and original `clientMessageId` for explicit
retry. Seven send regressions covered malformed responses, interruption
and cancellation. No server contract or deployment change is required.

The 24 status/body combinations passed with real Response objects. Counts
below start after the failed independent read and exclude unrelated session
and realtime traffic. All cases produced zero automatic edit submissions.

| Independent read | Additional requests |
| --- | --- |
| 401 or 403 | 0, including after re-enabling the retired controller |
| 429 with a 30-second delay | 0 at 0 and 29,999 ms, through 100 resets, content hints and retry attempts, and on timer expiry |
| Manual recovery at 30,000 ms or after a 503 | 1 cursor-free context with `saved: true` and 1 check for the edited message |

Authenticated Chromium tests sent a real expired cursor to the API and
injected errors on the independent read for the edited ID. Empty 401 and 403 responses
removed the editor and history. An empty 429 disabled retry for the
two-second test cooldown. The draft stayed out of DOM text and the
accessibility snapshot. Manual recovery restored the exact draft and
required review of a concurrent revision. These simulated HTTP failures
do not test an external proxy configuration.

Local validation passed with 3,552 unit tests, 20 editing database tests
and 55 browser checks across editing, messages, live, reliability, search
and bookmarks. Lint, six typechecks, both builds and the disposable
database cleanup audit passed.

## Manual acceptance

- With editing off, check there are no participant actions or editing requests.
- Enable the four settings. Send, select a pending reply, draft a new message
  and edit a different message using keyboard controls at 320px and high zoom.
- Check focus, cancellation, multiline input, IME composition, screen-reader
  announcements and the unchanged composer, position, timestamp and unread state.
- Edit concurrently in two sessions. Review the conflict and explicitly save.
  Retry both original send and accepted edit. Check only one logical change.
- Verify a peer sees current content and no history. Inspect own history.
  Search old and new terms, check replies, pins, reactions and saved results.
- Disconnect and reconnect a viewer. Check current content and blocked peers.
- Submit a stale report. Reopen it on current content. Inspect as an authorised
  investigator, protect or remove, and verify author withdrawal and audit.
- Rejoin, mute, suspend and expire access. Confirm stale tokens are rejected.
- Disable editing again and confirm current content and case evidence survive.

## Operational limits

A generic hint can refresh another open room belonging to an eligible user.
Realtime delivery is best effort and HTTP authority remains decisive. Search
and saved reads retain existing cooldowns. Only the bounded rendered window
is reconciled. Historical mention labels are not reconstructed. The author
cannot selectively remap ambiguous identical markers. New authentication,
private editing, restore, uploads and CHAT-R59 are outside this change.
