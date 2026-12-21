# TS-CHAT-021A — Reply retry ownership and realtime visibility

Reviewed baseline `b60af7ccd719b99dba5d0b5e194005a7e7f461fe` on
`feature/ts-chat-021-message-replies`. This correction belongs to
[draft PR #16](https://github.com/ShareMyWebStuff/tutorseekers-railway/pull/16).
The [021 rollout and rollback](ts-chat-021-handover.md#permissions-deployment-and-rollback)
still apply. No schema, deployment catalogue, server policy, API, dependency,
production configuration or realtime protocol changed.

## Reproduction and correction

| Finding | Observed at the reviewed baseline | Corrected behaviour |
| --- | --- | --- |
| CHAT-R43 | An ordinary retry and an invalidated selection both had an absent target ID. An acknowledgement cleared the invalidation, allowing a draft to be sent as ordinary text. | An unrelated acknowledgement retires only its attempt. Send and Enter issue zero requests for the protected draft until explicit cancellation or a valid replacement. Recovery itself sends nothing. |
| CHAT-R44 | Retry captured the current selection version. After cancelling and selecting A again, acknowledgement of the earlier reply cleared A for different text and cleared both A and the draft for identical text. | Each attempt keeps its first draft and selection revisions. Both newer drafts keep A. A subsequent explicit send has a new UUID and retains A. |
| CHAT-R45 | Socket cleanup retired occupancy and search but left live quotes, own acknowledgements and the composer preview intact. A held response could add another quote. | Retiring the active subscription immediately conceals these projections. Only a current authorised history or visibility response can reopen them. The editor keeps its text and never silently reselects an original. |

The first 60 controller cases on the baseline produced 45 passes and 15
failures. The failures included the two original retry reproductions, same-text
edits, A to B to A, delayed target rejection and rejected-text restoration.
The expanded tests also exercise the existing access, cooldown and recovery
paths. The retry collection remains capped at five, rejected submissions at
five, provisional acknowledgements at 20 and combined retained messages at 200.

## Submission ownership

`src/components/chat-messages/controller.ts` uses the original immutable
attempt object as a local weak key for its draft revision and reply selection
revision. Actual text changes advance the draft revision, including editing
away and back. Explicit selections, cancellations, restoration and invalidation
of a selected original advance the selection revision. Authority revalidation of
an unchanged selection preserves its identity.

The wire identity remains the sender's client UUID, authored body and optional
original ID. A retry reuses that same object. Matching content can locate an
unresolved submission but cannot prove ownership. Send on the unchanged
composer retries safely. A new intent with matching content is paused with an
explanation. Retry message checks the old UUID. Dismiss reminder removes a
local reminder and a later Send can create another copy. Dismissal cannot
unsave a persisted message. Existing duplicate and burst controls still apply.

An acknowledgement retires its own recovery entry. It clears the editor only
when both revisions still match and the selection remains valid. History runs
after the send outcome has settled, so a failed refresh cannot make an accepted
send uncertain. A target rejection only invalidates its own selection. Restoring
rejected text refuses an unrelated selected original. Restoring a reply without
an original requires explicit selection or cancellation. Retiring attempts and
ending account ownership release their metadata. Retry entries never include
quoted bodies, names or client revisions.

## Realtime visibility and navigation

`use-realtime-room-messages.ts` retires an established source during layout
cleanup before paint. A pending initial subscription and the Strict Mode setup
rehearsal have no established source to retire. Existing connection scope,
room and subscription IDs, stopped callbacks and acknowledgement epochs guard
replacement. The existing burst coalescer and paced history controller recover
the retained window. This introduces no new timers, sockets or polling.

`workspace.tsx` starts with quotes concealed, captures the viewport on loss
and withdraws search readiness. Search already cancels active requests and
discards protected results and context while preserving the historical reading
pause. The reader can explicitly return to latest. Ordinary HTTP messaging,
cursor checkpoints and the same account's editable draft survive socket loss.
Confirmed access loss still clears the entire conversation and editor.

The controller scrubs quotes from backing history blocks, displayed messages
and provisional sends. A subscription change advances a local epoch. Sending
and history work retain the epoch they started under. Late acknowledgements
can confirm persistence without replacing a newer projection. Offline HTTP
updates stay masked. Resubscription alone reveals nothing. Reconciliation
under the replacement subscription checks present visibility, including
moderation, bilateral blocking, membership and session validity. The user
must explicitly choose a new original after invalidation.

## Browser evidence

The native Chromium reproduction kept the student tab visible and focused.
It closed only that student's Socket.IO transport and held ticket renewal,
leaving HTTP and an independent moderator session available. It held a real
successful send response containing an authorised quote, removed the original
and delivered the delayed response. Each cell counts live or provisional
quotes followed by selected composer previews.

| Checkpoint | Baseline | Corrected |
| --- | --- | --- |
| Disconnected | 2 / 1 | 0 / 0 |
| Independent moderator removed the original | 2 / 1 | 0 / 0 |
| Older acknowledgement released | 3 / 0 | 0 / 0 |

The eligible peer quote returned after fresh reconciliation. The removed
original stayed unavailable and the draft stayed protected. The mobile
fixtures checked the actual stored UUIDs and targets, keyboard cancellation,
feedback and horizontal overflow at 320px and 390px. The shared fixture seeds
62 messages at once, so the spam-enabled test uses the content-control suite's
test-only burst allowance. The default duplicate rule rejected a fourth
identical new submission. An idempotent retry consumed no duplicate allowance.

Another browser case disconnected during an established historical view.
The context disappeared and reading stayed paused. On explicit return to
latest, a restored original was available and an original whose author had
blocked the viewer remained hidden. Further disconnects covered membership
removal and session expiry. The expiry check received HTTP 401 and verified
that the editor, draft and message content were gone.

An early version held a reconnect ticket past its lifecycle. Releasing it
raised a Playwright route error. A subsequent run exposed a race where loss of
authority removed the refresh control before the click landed. The test now
fails ticket attempts during that outage and expires the session as the refresh
request leaves the browser. The focused scenario and full browser suite passed.

## Validation on 21 December 2026

| Local command or test set | Passed |
| --- | --- |
| `node --import tsx --test tests/chat-replies.test.ts` and `npm run chat:test:replies` | 73/73 each |
| `npm run chat:test:search` | 71/71 |
| `npm run chat:test` | 1,604/1,604 |
| `npm test` | 3,293/3,293 including the above subsets |
| `npm run chat:test:replies:db` | 39/39 |
| Native chat messages, live notifications, message moderation, moderation realtime and visibility, unread, unread navigation and reconciliation, realtime room messaging | 137/137 |
| `npm run chat:test:replies:browser` | 25/25 |
| `npm run chat:test:search:browser` | 19/19 |
| `npm run chat:test:messages` | 9/9 |
| `npm run chat:test:live` | 12/12 |
| `npm run chat:test:reliability` | 1/1 aggregate suite |
| `npm run chat:test:unread` | 20/20 |
| `npm run chat:test:moderation` | 21/21 |
| `npm run chat:typecheck`, `npm run realtime:client:typecheck`, `npm run lint`, `npm run build`, `git diff --check` | Passed |

These are Node runner totals, including aggregate tests. The seven browser
suites total 107 tests and the two native database runs total 176. The final
runs had no skips or cancellations. Additional browser cases and fixture
corrections were made during validation. The application code stayed fixed
through the production build and subsequent browser suites. The final browser
file also passed targeted lint and the chat type check.

The permanent regressions are in `tests/chat-replies.test.ts`,
`tests/chat-live-client.test.ts` and `tests/browser/chat-replies-browser.test.ts`.
They cover delayed work, Strict Mode, stale subscription callbacks, coalescing,
first connection, repeated disconnects and the authenticated scenarios above.
Local logs and Chromium screenshots are under ignored `dist/ts-chat-021a/`.
All four reply fixtures closed with zero sockets, transports, subscriptions
and pool clients. The final three-database audit found no temporary roles,
fixture schemas or other clients. Cleanup removed the owned container,
anonymous volume and temporary credential file. It preserved all five existing
containers and four existing volumes.

## Limits

An unresolved attempt may already have persisted. Dismissing the reminder
cannot determine that outcome. Explicit retry is the safe way to confirm it.
Quotes and new reply selection remain unavailable until the subscription and
fresh authority check succeed. The existing pacing and server cooldown can
delay this recovery. Historical context discarded on disconnect requires
deliberate navigation. No production services or flags were changed.
