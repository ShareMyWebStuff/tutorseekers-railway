# TS-CHAT-022 Room mentions and notifications

## Scope and authority

The starting point is `92c91dfccf8066477dbbf4f2ebc9101e36fcdca8`. Creation
is opt-in. Stored messages and notification choices remain readable with
creation disabled. No production migration or configuration change is included
in local qualification.

The directory and invitation tools have management privileges. Occupancy and
typing depend on separate consent and online state. Neither is a suitable
directory of ordinary room participants. Suggestions use a window of the
latest 256 messages at or after the caller's history boundary. Within that
window a current author must have a non-removed message in their continuous
admission. A single query checks active membership, bilateral blocks, owner
eligibility and blocking, audience, adult status, account bans, messaging
status and tutor verification with the shared room-read predicate. Posting
authority is required for the caller. Reading authority is sufficient for a
recipient. Supervised audiences remain unavailable.

Only the safe room display label and opaque selection reference leave the
server. The room label formatter suppresses contact-like values. Generic
fallback names, self and ambiguous normalised names within this candidate
set are omitted. A matching name outside the window cannot receive a message
through another author's selection. No online state, match totals, administrator
fields, URLs with search terms, or searchable user IDs are introduced.

## API and composer

`POST /api/chat-rooms/[roomId]/mentions/suggestions` uses the existing trusted
origin, session and encrypted `X-Chat-Context` checks, no-store response and
a separate database request lane. Send JSON `{"query":"Al","limit":10}`
and expect `{ok:true,items:[{label,reference}]}`. An empty query returns
recent suggestions. Search accepts up to 60 code points. The picker debounces
for 250 ms, cancels superseded requests and rejects responses from old drafts
and authority epochs. A 429 preserves the Retry-After deadline across editing,
Escape and reopening the picker. New input after the deadline initiates a
fresh request. No automatic resend or polling occurs.

Type `@` at the beginning, after whitespace or after an opening bracket.
Arrow keys move selection. Enter accepts a highlighted result before normal
submission. Escape dismisses suggestions before cancelling a reply.
Shift+Enter inserts a line break. Composition bypasses selection and sending.
Numbered removable chips match the generic markers in order. Edits use the
pre-input textarea selection to shift unaffected spans, discard touched ones
and retire ambiguous replacements. Undo, redo and pasted text never create
an authenticated relationship. Deleting the draft clears its selections.

The existing message POST accepts optional `mentions` alongside `body`,
`clientMessageId` and optional `replyToMessageId`. Each occurrence is exactly
`{start,end,reference}`. Offsets are zero-based UTF-16 code units with an
exclusive end. The marker is exactly `@Participant` (12 ASCII characters)
in an otherwise unmodified valid Unicode body. Spans must be in order and
non-overlapping. The server converts their starts to Unicode code points
before PostgreSQL substring checks and projects them back to UTF-16 for React.
Combining marks, emoji, whitespace and newlines remain authored text.

The reference uses AES-GCM with a domain-separated key from the existing
authentication secret. The actor including session and the room scope the
key. It authenticates sender and target admissions and generations, target
identity, label and expiry. An authenticated opaque equality tag lets the
client compare two selections of the same admission across fresh nonces.
The ten-minute selection lifetime applies to new sends. An unavailable
selection returns HTTP 400 `MENTION_UNAVAILABLE`. The author must correct or
clear invalidated selections. No silent plain-text fallback occurs on denial.

## Persistence, replay and controls

Migration 038 adds two columns with empty defaults to the existing immutable
message. `mentionSpans` is an ordered JSONB array of internal identity,
admission timestamp and code-point position. The invoker trigger checks marker
locations, non-overlap, same-room active admissions, self-exclusion and counts,
then derives `mentionRecipients`, a distinct UUID array. The relationship
inherits the message primary key, room and update/delete guards. Admission is
validated at insert time so later departure does not cascade to history.
Only protected identities survive account retirement. No names, copies of
messages or opaque credentials are added to storage.

The canonical transaction adds verified target accounts to the existing
sorted user, profile and identity locks before session and room locks. Existing
membership and blocking changes serialize against those locks. The sender
advisory lock follows room locking and also runs for mentions when optional
spam controls are disabled. Replay compares sender, continuous admission,
room, UUID, exact body, reply ID and canonical occurrences before applying
new-send checks. Fresh nonces do not change equality. Different relationships
return 409. Expired references and departed recipients cannot prevent current
authorised replay. Rotating the authentication secret or replacing the session
invalidates old credentials. An uncertain retry must use its original UUID.

New sends recheck posting, reply, eligibility, expiry, both recipient limits,
content and spam controls before insertion. Content is checked with the marker
and with structured markers removed to catch split phrases. A partial index on
sender and descending creation time covers only messages with contributions.
A PostgreSQL-clock rolling minute reads at most the configured allowance in
newest-first order. Each message costs its distinct recipient count. A replay
or rollback costs zero. A 429 reports the wait until enough contributions
expire. Ordinary HTTP budgets remain separate. The immutable insert is also
the existing sequence allocation and committed-message delivery boundary.

Attempts retain the original UUID, body, reply ID and spans without chip
labels. Draft and selection ownership protect newer edits, even when two
selections produce the same marker. A stale acknowledgement cannot erase
a replacement selection. Unknown outcomes use the existing bounded retry
collection. Rejected-text restoration requires explicit correction of retired
relationships. Reply cancellation preserves selections and vice versa.

## Projection and recovery

The bounded reply projection fetches internal spans by message primary key.
Pages containing mentions use one additional set query for visible candidates.
The public projection is `{start,end,label,isCurrentUser}`. React highlights
the current admission as **@You**. Unavailable or aged-out names become
**@Participant**. Removed messages lose all mention metadata. Initial, older,
newer, retained-ID, search context, acknowledgement and replay use the same
projection. Quoted previews and search snippets always use generic text.
Display names are never inserted into the text index. Literal user-entered
names remain searchable ordinary text. A quote cannot inherit recipients.

The existing subscription carries a content-free `chat:room:mentions-reset`
with version, room and subscription IDs. Changes in membership retire room
projections. Account changes also intersect local subscriptions in batches
of 256 with the affected account's memberships, including offline members.
The client discards suggestions, protected labels and affected context and
requires current HTTP reconciliation. A disconnect cannot restore credentials
or labels merely by reconnecting. Scope changes discard protected drafts.
Conservative room-wide invalidation can require reselection after an unrelated
membership change. As with existing live moderation, a service cannot react
to a database change before receiving its signal.

## Notification preferences

| Effective policy | Ordinary | Direct selection |
| --- | --- | --- |
| Global off | Suppressed | Suppressed |
| Inherit with global on | Ordinary | Mention |
| All messages with global on | Ordinary | Mention |
| Mentions only with global on | Suppressed | Mention |
| Timed or permanent mute | Suppressed | Suppressed |

The existing admission-bound preference row accepts `mentions`. A temporary
mute overlays this mode until expiry. Existing rows keep their effective
behaviour. The account-private publisher retains its existing bounded join
of up to 32 messages and 1,000 connected users. A recipient match is an array
membership test, with no join multiplication. Admission time, history, session,
moderation, preference timestamps and bilateral blocking remain authoritative.
No extra WebSocket, delivery pipe, durable counter or history replay is added.

Version 1 is unchanged. Version 2 requires exactly `kind: "mention"` in
addition to the existing fields. The generic text is "Someone mentioned you
in a chat room." Room names follow the existing content preference. A bounded
map remembers one boolean per tracked contribution. Withdrawing the last
mention restores ordinary wording or removes the card. Incomplete overflow
falls back to generic wording. The same foreground coordination, active-room
suppression, sound throttle and expiry apply to both kinds. The ordinary read
cursor counts each visible message once irrespective of notification choices.

## Configuration and Railway

| Web environment variable | Default | Valid values |
| --- | --- | --- |
| CHAT_MESSAGE_MENTIONS_ENABLED | false | true or false |
| CHAT_MESSAGE_MAX_MENTIONS | 10 | 1 to 10 distinct recipients |
| CHAT_MENTION_SUGGESTION_LIMIT | 10 | 1 to 10 results |
| CHAT_MENTION_SEARCH_REQUEST_LIMIT | 60 | 1 to 300 searches per minute |
| CHAT_MENTION_RECIPIENT_LIMIT | 30 | 1 to 300 recipient contributions per minute |

There is also a hard limit of 20 occurrences. Invalid configuration closes
creation. No new secrets are required. Follow the [restricted grants and
deployment order](chat-production-deployment.md#room-mentions) through 038,
realtime first, compatible web second and activation last. Roll back creation
with the flag while retaining compatible readers, replay and preference
enforcement. Old notification readers cannot enforce mentions-only mode.


## Qualification on 21 December 2026

The disposable loopback PostGIS fixture used two CPUs and 1 GiB. The performance
test populated two overlapping platform rooms with 1,001 active members each,
10,000 initial messages and 100 recent author messages in the measured room,
one bilateral block, one removed original, a single mention, repeated mentions
and maximum-sized replies. No hardware-dependent gate is used in CI.

| Operation | Median ms over five samples |
| --- | ---: |
| Suggestions including transaction | 25.73 |
| Ordinary send | 18.80 |
| Reply with ten recipients and twenty occurrences | 47.13 |
| Initial 50 | 30.79 |
| Older 50 | 19.10 |
| Historical search context | 32.91 |
| Notification eligibility for 1,000 connected accounts | 46.32 |
| In-memory aggregation of 100 contributions | 1.49 |

Five concurrent maximum sends completed in 253.03 ms in one measured run.
The performance fixture sets the allowance to 300. A separate cross-room
race admits exactly two of six concurrent sends under an allowance of two.
The notification batch returned 999 eligible users, including exactly ten
mention contributions. Repeated selections did not multiply the results.

The test runs `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` on the production
statements. These are warm local samples, each with zero shared blocks read.

| Statement | Execution ms | Shared hits | Observed access |
| --- | ---: | ---: | --- |
| Suggestions | 7.312 | 6,829 | Room/sequence unique index, member and profile keys, both block indexes |
| Notification batch | 29.931 | 22,026 | Message/room unique index, member identity, preference and moderation indexes |
| Sender budget | 0.057 | 3 | Partial chat_room_mention_budget_idx |
| Reply projection | 0.146 | 24 | Message/room unique index, moderation keys and block indexes |

No membership download or per-mention query is needed. Projection storage is
bounded by 20 occurrences per message. The picker returns ten results at most
and the sender budget reads at most 300 rows. Notification processing retains
the existing fixed queue and tracking limits. These figures do not establish
production latency, performance beyond this fixture or cold-cache throughput.

## Validation evidence

All database and native Chromium runs used disposable schemas in the dedicated
loopback PostgreSQL/PostGIS container. Browser suites ran serially. The wider
suites ran during development, followed by focused reruns for changed paths.
Totals below overlap. They should not be added together.

| Check | Result |
| --- | --- |
| `npm test` | 3,302 passed, including the search, content, reply and mention unit suites |
| `npm run chat:test` | 1,613 passed after the moderation visibility review |
| `npm run chat:test:mentions` | 9 passed |
| Live client, replies and mentions focused unit rerun | 97 passed |
| `npm run chat:test:db` | 665 passed across the chat integration files |
| `npm run chat:test:mentions:db` | 11 passed on expanded coverage, including the large fixture |
| `npm run deploy:manifest` | Catalogue regenerated from the guarded migrations |
| `node --import tsx --test tests/integration/deployment-preflight.test.ts` | 89 passed, including catalogue drift, missing grants, prohibited reads and missing guard |
| `npm run chat:test:unread` | 20 passed |
| `npm run chat:test:notifications` | 16 passed |
| `npm run chat:test:moderation` | 21 passed |

The restricted web LOGIN fixture created and projected a structured mention
using the reviewed column grants. The live browser fixture used restricted
realtime credentials. It verified SQLSTATE 42501 for both message body and
occurrence reads. Private realtime delivery succeeded with only the extra
recipient projection. The CI database job includes the focused mention
integration suite. Browser evidence comes from local Chromium.

Initial development runs caught a synchronous cross-room denial assertion,
ambiguous names in the synthetic concurrency fixture, a TypeScript narrowing
error and outdated listener counts. The live client now asserts five listeners
including exactly one mention reset and zero after unmount. The expanded browser
run exposed a gap between socket readiness and fresh projection authority.
The composer now advertises the picker only after current authority is ready.
The tests wait for that user-visible state.

| Final focused checks | Result |
| --- | --- |
| `npm run chat:test:mentions:browser` | 12 passed, zero skipped, exit 0 |
| `npm run chat:test:replies:browser` | 25 passed before the final visibility review |
| `npm run lint` and focused browser ESLint | Passed |
| `npm run chat:typecheck`, `npm run deploy:typecheck`, `npm run messaging:typecheck`, `npm run perf:typecheck` | Passed |
| `npm run realtime:typecheck`, `npm run realtime:client:typecheck` | Passed |
| `npm run build`, `npm run realtime:build` | Passed |
| Working tree and staged Git whitespace checks | Passed |

A reply rerun timed out in its setup when the Jump to latest button detached.
The unchanged suite passed again in isolation. The first combined cooldown
case reused the previous editor value, which generated no input event. Its
interception also remained installed for logout when the assertion failed.
The fixture now starts that case with a fresh editor and unroutes in a finally
block. Dismissal and reopening still occur in the same composer and issue one
request total. All final browser scenarios finished with natural termination.

The Chromium checks exercised pointer, touch and keyboard selection, narrow
widths, delayed results, reply removal, a lost acknowledgement, account change,
blocking, departure, disconnection, temporary transport failure and current
authority recovery. Two recipient tabs produced one foreground card. The
observed foreground events for the notification case were one mention and
one later eligible ordinary message, with no extra event for the replay,
repeated recipient, mentions-only ordinary message, mute or global disable.
Local screenshots are under `dist/ts-chat-022/browser04/browser/` (320 and
390 pixel pickers, highlighted receipt and private card). These generated
fixtures are excluded from version control. Physical devices and production
services were not exercised.

## Final visibility review

Creation can be switched off while previously stored mentions remain readable.
A membership reset must cover historical search context independently of the
live message list. It must also cover a pending history response or send
acknowledgement that could introduce the first protected name. The client
now checks each source separately, including held responses during moderation.
A picker-only reset discards selections and suggestions without requesting
another page. It does not change session or search readiness.

Three regression cases exercise these paths. The combined mentions, live
client, moderation, replies and search unit rerun passed 180 tests. Chat
typechecking, focused ESLint and the production build passed. The rebuilt
Chromium mention suite passed 12 checks with zero skips and exit code 0.

The first CI run on bde25e3 exceeded the one-second maximum in the existing
30-second unread reconciliation test. The log reported no actual delay. This
workload calls the membership manager directly without the server's mention
reset handler. A local rerun recorded 300 changes, zero starved tabs and a
maximum of 860.10 ms. The same CI step passed on retry without any code or
threshold changes. The exact cause of the first timing outlier is unknown.

## TS-CHAT-022A Mention composer reliability and recipient limits

On the reviewed `a391121` baseline, all seven new unit cases and four
browser scenarios failed. The browser recorded an extra message request
after a 429 and accepted a third recipient under a two-person cap.

- **CHAT-R46** pairs the native beforeinput range, type, prior value and
  composition state with the matching input. Direction resolves repeated
  characters. Edits shift unaffected UTF-16 spans and remove touched
  relationships. Uncertain edits keep the text and provably unaffected
  selections, then block sending until explicit review or draft clearance.
- **CHAT-R47** consumes Enter throughout lookup, including debounce, failure,
  empty and rate-limited states. Results allow selection. Escape dismisses
  before reply cancellation. Shift+Enter and the explicit Send button still
  work. The debounce remains 250 ms and Retry-After survives dismissal.
- **CHAT-R48** adds optional `mentionRecipientLimit` to the authorised room
  response for enabled writers. This is the lower of the configured maximum
  and static recipient budget. Remaining allowance stays private. The composer
  checks admission tags and the separate 20-occurrence cap after replacement.
  A lower limit preserves the draft for correction. Missing limits prevent
  new selections. The server retains eligibility, budget and replay checks.

Migration 038, environment variables, realtime events and deployment order
are unchanged. Mention creation remains off by default.

Node 24 validation passed with zero failures and skips in the final runs.
The 19 focused mention unit tests are included in the 3,312 passed by `npm test`. The
disposable PostGIS suite passed 12 tests. Chromium passed 17 mention and
25 reply checks, including request counts and exact wire offsets and
references. Composition and a missing native edit event were simulated
in Chromium. Lint, chat, messaging, realtime, realtime client, deployment
and performance type checks, both builds and Git whitespace checks passed.
