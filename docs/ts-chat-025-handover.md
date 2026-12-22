# TS-CHAT-025 · Personal saved messages and bookmarks

## Using saved messages

Use **Message actions → Save message** on a readable original, including
your own. The filled bookmark and **Saved** text indicate your selection.
**Remove from saved** works on either the original or its saved card. A
room pin, reactions and a personal bookmark can coexist. None of the
bookmark commands posts, edits, marks read or creates a notification.

Open **Saved messages** from Chat Rooms or a conversation. Search the text,
select a room, clear both filters or move between pages. A card shows the
current room and author, two timestamps, a bounded plain text preview and
a reply label where applicable. It never reconstructs a quotation. Mentions
retain the neutral stored placeholder in previews. Open the original for
the current authorised names and full message.

**View original message** opens the existing conversation in a new tab.
The original tab retains its composer, including reply and mention choices
subject to the usual access recheck. A fragment identifies the target
without adding it to the HTTP URL. The workspace retains it through session recovery,
pauses automatic read progress and requests a fresh historical window.
It scrolls to and focuses the selected article with a visible outline and
respects reduced motion. Return to the saved tab or follow its link in the
room. **Return to latest messages** resumes normal live reading. Losing
focus can trigger the directory's full session recheck and clear filters.

## Authority and lifecycle

| Current situation | Save or read | Existing association |
| --- | --- | --- |
| Eligible adult member, readable original inside the current admission | Yes, including own messages | Active |
| Posting mute, locked or archived room with read access | Yes | Active |
| Bilateral author block, owner block, suspension, expired room, lost account or tutor eligibility | No | Suppressed while inaccessible |
| Administrator, outsider, retired identity, revoked or expired session | No | No access through the saved API |
| Leave, removal, admission replacement or loss of active membership | No access through the former admission | Retired in the same transaction |
| Ordinary unprotected report | Unchanged | Retained |
| Moderator removal or protected case, including escalation or upgrade | No | Retired even when disabled |
| Restored original or readmission | Only under current visibility rules | No automatic revival |

Ownership comes exclusively from the authenticated actor. The room API
checks the current session, conversation context, membership, history
boundary, bilateral blocks and final moderation state. The collection uses
the same set-based read policy as unread aggregation and additionally
checks the original sender, admission, removal and protection. An eligible
directory user can remove an owned reference with its opaque revision even
after it becomes hidden. **Manage unavailable bookmarks** deliberately
clears all currently inaccessible saved references at or before the supplied
page cutoff. This releases quota without showing hidden counts, rooms or
reasons. It includes temporary restrictions and cannot be undone.

No author, tutor or administrator gets a participant's private collection
through the application. The web database role is trusted to implement
ownership. The database owner retains administrative access. There is no
bookmark table access for the realtime role. No browser storage of previews,
searches, tokens or IDs is needed. Only session-scoped retry deadlines use
the existing cooldown storage.

## Data and concurrency

Migration `044_chat_room_message_bookmarks.sql` follows 043. The primary
key of `chat_room_message_bookmark` is owner identity plus message. Composite
foreign keys bind the original and member to the same room. The remaining
fields are admission timestamp, saved timestamp, active flag and revision.
Partial indexes serve owner ordering, room filtering and message retirement.
No text, name, quote, credential, reaction or pin is copied. Inactive rows
retain a revision to fence delayed writes. Active capacity is bounded, while
the number of inactive rows can grow with distinct originals ever saved.

Room mutations take canonical actor and shared room locks before the
per-owner transaction advisory lock. All quota-changing user commands
share that lock across rooms. Desired state makes retries idempotent.
A stale command cannot reverse a newer decision. A fresh re-save increments
the revision and changes the timestamp. Removal from the list matches
the owner's active revision. An old removal is a harmless no-op.
Protection and moderation use the existing exclusive room order.
Invoker triggers reject invalid activations and retire incompatible
references after persisted changes. Quota counts only active rows.

## HTTP and search

Every endpoint below uses same-origin JSON POST under `/api/chat-rooms`,
trusted origin checks, a validated session, `X-Chat-Context` and no-store
responses. Use the session-specific directory scope on collection requests
and the encrypted room context elsewhere.

| Path | Request | Success |
| --- | --- | --- |
| `/{roomId}/bookmarks` | `ids`, 1–200 distinct message UUIDs | Eligible `items` containing id, saved and revision |
| `/{roomId}/bookmarks/change` | `messageId, saved, revision` | `changed` boolean |
| `/bookmarks/search` | `query` (empty for browse), optional `roomId, cursor` | Up to 25 cards, room options, next cursor, cleanup capability and next room expiry |
| `/bookmarks/remove` | `messageId, revision` or only the cleanup revision | `changed` boolean |
| `/{roomId}/search-context` | `messageId, saved:true` and optional context cursor | Current authorised history, at most 51 messages |

Responses use the existing `ok` envelope. Invalid inputs, authentication,
authority loss, stale revisions, throttling and service failures follow the
room API. Capacity returns 409 with `BOOKMARK_LIMIT` and the configured
maximum. The server never accepts owner fields from clients.

Search normalises 2–100 characters and up to ten words using the room
validator and simple PostgreSQL full text matching. Parameterised queries
start with the owner's active references, apply access before search and
derive room options solely from eligible originals. Only eligible results
are paginated. The keyset uses descending saved time with microseconds and
message UUID. Cursors bind the account, session, normalised query and room
and expire in ten minutes. A new save above the current page appears on
return to page one. There is no frozen collection snapshot. An expired
cursor can be cleared by resubmitting the search. Superseded requests
cannot install earlier results.

## Realtime and recovery

The transaction publishes `chat.bookmarks.changed` only for an actual
change. PostgreSQL delivers it after commit. Only the internal dispatcher
sees the account routing key. It coalesces by owner and rechecks active
sessions in batches of 100. Existing sockets receive only
`chat:bookmarks-changed` with `{version:1,reset:false}`. No room broadcast,
message ID, content, count or identity accompanies a mutation.

Moderation and migration 043 eligibility changes produce generic reset
hints for current readers independently of bookmark existence. This works
outside the room. The existing unread reset path covers membership,
blocking, account and recovery changes. The client discards projections
on authority changes and disconnection, then rechecks on reconnection.
A deadline withdraws the saved page at the earliest eligible room expiry.
Live history reads retain only overlapping, continuously displayed slots
and coalesce changes into a trailing read. Navigation and invalidation
cancel obsolete work. No polling or additional sockets are used.

Read and mutation lanes use the existing database limiter. Reads default
to 120 per minute. Nonempty searches also consume the room search budget
(default 20 per minute). Retry-After applies across remounts and reconnects.
Uncertain writes are never replayed. The user can inspect current state and
retry deliberately. A verified realtime connection is required for live
saved presentation. During an outage the page withholds cards.

## Configuration and rollout

| Variable | Default | Scope |
| --- | --- | --- |
| `CHAT_MESSAGE_BOOKMARKS_ENABLED` | `false` | Set exactly `true` on realtime first, then web |
| `CHAT_MESSAGE_BOOKMARK_LIMIT` | `1000` | Web, integer 1–1000 |
| `CHAT_MESSAGE_BOOKMARK_LIMIT_PER_MINUTE` | `60` | Web, integer 1–300 |

Invalid bounds disable the feature on web. Lowering capacity does not
delete saved items. Apply 044 with writers drained and grant the web role
SELECT, column-limited INSERT and UPDATE as specified in the
[Railway sequence and grants](chat-production-deployment.md#private-saved-messages-044).
Verify the manifest with all three preflight roles before rollout. Roll back
by disabling web, refreshing sessions, then disabling realtime. Retain the
schema, privileges and lifecycle triggers. No production changes were made.

## Qualification

The isolated local PostgreSQL/PostGIS fixture used 1,001 room members,
10,000 historical messages, 50,000 other owners' references and a viewer
starting at 999. Six distinct simultaneous saves finished in 69.07 ms.
Exactly one committed. Five returned the capacity conflict. The resulting
collection contained 1,000 active references. Another test races removal
and saving across two rooms at a limit of one.

| Operation | PostgreSQL execution time (ms) |
| --- | ---: |
| First page | 23.094 |
| Next page | 20.631 |
| Room filter | 22.997 |
| Text search | 33.282 |
| 200 history indicators | 1.165 |
| Message retirement lookup | 0.036 |
| Membership retirement lookup | 0.306 |

These are individual local `EXPLAIN (ANALYZE, BUFFERS)` observations.
Retirement measures candidate selection only. Indexed bitmap access drove
owner and retirement queries. Indicators used primary-key probes. No plan
scanned the entire message or bookmark table. Query work scales with the
owner's bounded active references, including computing eligible room
options. Search may check up to 1,000 original bodies. The client retains
one result page, at most 39 previous page cursors, eligible room labels
and a 200-message indicator window. A burst of 100 owner events required
two dispatcher executions. Delayed window tests append every 2.1 seconds
with 0.5, 2.2 and 7.4 second reads. Each retained one in-flight read and
made progress during arrivals. These measurements are not production SLAs.

| Local command or suite | Result |
| --- | --- |
| `npm run chat:test:bookmarks` | 11 passed |
| `npm run chat:test:bookmarks:db` | 17 passed |
| `npm run chat:test:bookmarks:browser` | Two consecutive passes on the final build |
| `chat:test:messages`, `live`, `unread`, `notifications`, `moderation`, `safeguarding` | 9, 12, 20, 16, 21 and 1 passed respectively |
| `chat:test:search`, `replies`, `mentions`, `pins`, `reactions` | 71, 73, 19, 17 and 33 passed |
| Search, pins and reactions `:db` scripts | 33, 26 and 22 passed |
| Search, pins and reactions `:browser` scripts | 19, 6 and 1 passed |
| Migration, restricted reply writer, deployment preflight, moderation, realtime moderation and live notification integration tests | 180 passed |
| `npm test` | 3,375 passed |
| Chat, messaging, realtime, realtime client, deploy and performance typechecks | Passed |
| `npm run lint`, `npm run build`, `npm run realtime:build` | Passed |

Node 24.10.0 and Chromium 157 used isolated database and browser fixtures.
The browser checked keyboard operation and overflow at 320, 375, 768, 1280
and 1920 px. A first rejoin fixture omitted the required generation. The
corrected fixture passed. An initial browser run exposed a focus failure
and another missed historical context. Retaining the fragment during
session recovery and deferring focus only for saved links addressed these.
An earlier ordinary search run timed out reopening the panel. The original
search focus timing was restored and its suite rerun unchanged. The full
unit run overlapped navigation edits. Targeted tests, lint, chat typecheck
and the web build were repeated afterwards. The database CI job now runs
the bookmark database script. Check the pull request for final commit CI.

Cleanup verified zero remaining fixture schemas, temporary roles or other
client sessions across the three disposable databases. The owned container,
anonymous volume and temporary configuration were removed. The three
loopback ports were reusable and pre-existing containers and volumes were
preserved.

## Manual acceptance

- [ ] Enable in staging with two accounts, two sessions for one participant and two rooms.
- [ ] Save an own message and a peer's message. Check selected text, private synchronisation and unchanged unread state.
- [ ] Exercise a pin, a reaction, a reply and a mention. Keep a draft while opening the list.
- [ ] Search, filter, clear and page in both directions. Open a historical original and check focus, highlighting and read cursor.
- [ ] Remove from both entry points. Check focus after removing the last card and order after re-saving.
- [ ] Test keyboard, screen reader and reduced motion at 320, 375, 768, 1280 and 1920 pixels.
- [ ] Check a low quota, cleanup of hidden references and Retry-After during reconnect.
- [ ] Block, revoke a session, switch accounts, leave and rejoin. Confirm no obsolete previews or controls.
- [ ] Remove, restore, escalate and protect while another session views the list, including a disabled interval.
- [ ] Verify restricted grants, listener recovery and the disable sequence before enabling any live traffic.
