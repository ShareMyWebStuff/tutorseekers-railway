# TS-CHAT-020A — search cancellation, cooldown and navigation recovery

Reviewed baseline: `9f37457145d6234e13218999c658282ece87f4fe`.
Existing branch: `feature/ts-chat-020-chat-message-search`.
Existing draft PR: https://github.com/ShareMyWebStuff/tutorseekers-railway/pull/15.
No migration, SQL, index, grant, authentication, server threshold, dependency or
infrastructure change is required. The original unrelated environment-example
edit stays outside this correction.

## Reproductions and root causes

Three deterministic permanent tests were added and executed before the fix.
The baseline produced 38 passes and exactly three failures:

| Finding | Before | Correction |
| --- | --- | --- |
| CHAT-R40 | A fixed clock at 1,000 received a 30,000ms Retry-After, but Clear reset deadline 31,000 to zero | Cooldown state belongs to the authenticated owner, independently of criteria and presentation |
| CHAT-R41 | Invalid input cancelled the context epoch but left contextBusy true | Retirement synchronously relinquishes operation-owned busy/loading state |
| CHAT-R42 | Cancelling initial context retained historical=true with no window | Pending navigation does not establish historical mode or replace the accepted window |

The same three tests pass after correction. The existing conflicting context
test was revised, retaining its security assertions while explicitly checking
initial cancellation, established-window closure and security invalidation.

After correction, R40 retains deadline 31,000 after Clear and issues zero extra
transport requests during the 30-second wait. At elapsed 29,999ms it remains
limited; at 30,000ms an explicit request is allowed, with no automatic request.
R41 immediately reports contextBusy=false and status=error after invalid input;
the old held result cannot alter it, and corrected input recovers normally.
R42 initial cancellation reports historical=false, window=null, selectedId=null
and readPaused=true. Cancellation of a replacement instead retains the exact
accepted window, target and cursors. Security invalidation clears those copies.

## Cooldown lifecycle

The controller uses the existing RoomChatClock convention. One deadline timer
publishes availability on expiry; it never submits a request. Clear, edits,
close/reopen, cancellation, latest navigation and temporary same-owner suspension
preserve the active deadline. New search, result pagination, initial context and
both context continuation directions enforce the same cooldown. Inputs/Clear
remain usable; request actions are disabled and the live status explains why.

Accepted 429 responses take the maximum applicable deadline. Request ownership
rejects obsolete 429 responses. A separate timer generation rejects old callbacks,
including callbacks invoked after a newer deadline or disposal. Early timer
delivery reschedules against the absolute deadline rather than releasing early.
At exactly the deadline controls become available without a network request.
An explicit request remains necessary. Denial/disposal clears timer, criteria,
results and cooldown; a replacement account receives a separate controller.

## Request ownership

There is at most one active operation record: kind, epoch and AbortController.
Retirement removes the record before aborting and immediately releases its busy
state. This applies even when a transport ignores AbortSignal or never settles.
New operations publish their own loading state after retirement. Completion,
failure and finally may act only while their exact operation still owns the
record. An old finally cannot release a newer operation's busy state or erase
its results, validation error or cooldown.

Cancellation of a normal search also clears Searching/Loading more presentation.
Invalid local input cancels pending work before publishing validation feedback.
No ownership or generation checks were removed.

## Accepted versus pending conversation state

Live history remains owned by the existing live controller. A pending initial
context request pauses reads and announces loading while that live conversation
stays mounted. Only an accepted current response establishes historical mode,
target, window and independent continuation cursors. A pending replacement keeps
the previously accepted bounded window, with no second historical snapshot.

Deliberate close, Clear, validation cancellation or replacement retires pending
work without changing the accepted conversation. It does not refocus/scroll the
previous target merely because busy became false. Only a newly accepted window
triggers target focus. The workspace checks the view operation's accepted result
before closing search, so an obsolete completion cannot close a newer panel.

Return/Jump to latest cancels pending context immediately, requests the canonical
live history and resumes through the existing authorised live-reading path.
These explicit cancellation controls remain available during context loading;
the ordinary live-history loading guard still prevents duplicate canonical work.
Search closes as part of that explicit return, including on desktop. A separate
user-intent token prevents completion from overriding a newer user request. The
normal live refresh's authority recheck still invalidates protected search work,
but is not itself a competing user navigation. Fresh canonical authority is
required before the workspace completes the return. Denial retires the intent.

The first browser qualification found an overly strict return guard that treated
that normal authority recheck as a competing user action. It was corrected, with
a permanent deterministic regression for authority rechecking versus denial.
The next qualification passed the navigation cases but found a browser assertion
using different validation wording from the existing validator. Its exact text
was corrected, retaining the validation/busy/read/anchor assertions. Failed runs
are retained alongside the successful evidence, with no raised timeouts.

## Read state, drafts and privacy

Read suspension is independent of historical mode and stays active after
deliberate cancellation reveals the live conversation. Clear/Close do not mark
additional messages read. Only the existing deliberate resume/latest/history
interaction paths resume observation. Historical windows cannot supply live-end
read evidence. Live checkpoints, retention and unread divider logic stay in the
existing controller and hooks. The composer is never replaced; multiline drafts
and the visible conversation anchor are tested across cancellation.

Security invalidation takes precedence over presentation retention: previews,
window and selected target are discarded, obsolete requests are cancelled and
there is no protected snapshot to restore. Historical mode without an authorised
window remains concealed and never falls back to cached live bodies during a
new context load. Denial/account replacement clears the whole owner. Moderation
retires affected selections/windows. Unavailable/uncertain responses retire the
unverified window and provide safe explicit recovery. No query, cursor, body or
identity logging/storage is introduced.

## Validation and delivery

Final commands, test totals, browser results, cleanup and exact-head CI evidence
are recorded below after final validation. Immutable local logs are under ignored
`dist/ts-chat-020a`; disposable credentials are never committed.

The local full unit command returned 3,219 passes with no failures/skips. Its
execution fingerprint records the final latest-button availability adjustment
during that run. It is not presented as an unchanged-final-source execution:
fresh final static/build/browser checks and the exact-head CI full unit run
qualify that last adjustment. No unchanged expensive local suite is repeated
merely to duplicate coverage already supplied by the final CI.

Changed files are limited to `search-controller.ts`, `search-panel.tsx` and
`workspace.tsx` under `src/components/chat-messages`; `tests/chat-search.test.ts`;
`tests/browser/chat-search-browser.test.ts`; the original search handover and this
corrective handover. No server/transport/SQL/deployment file changes are included.

| Validation | Result |
| --- | --- |
| Before-fix deterministic reproductions | 38 passed, exactly R40/R41/R42 failed |
| `node --import tsx --test tests/chat-search.test.ts` | 71 passed |
| `npm run chat:test:search` | 71 passed |
| `npm run chat:typecheck` | Passed again after final control change |
| `npm run realtime:client:typecheck` | Passed again, including browser TypeScript |
| `npm run lint` | Passed again, no warnings |
| `npm run build` | Passed after final control change |
| `npm test` | 3,219 passed; development fingerprint qualification described above |
| `npm run chat:test` | All its files covered by the broader unit command and fresh full CI |
| `npm run chat:test:search:db` | 33 passed |
| Native message/history/unread/navigation/reconciliation files | 65 passed |
| `npm run chat:test:search:browser` | Final 19 passed |
| `npm run chat:test:messages` | 9 passed |
| `npm run chat:test:unread` | 20 passed |
| `npm run chat:test:reliability` | 1 passed |

The final 49 browser tests terminated naturally with exit code 0. Search browser
evidence uses real authenticated production Next.js/PostgreSQL, a genuine 429,
held successful HTTP responses and exact anchor/draft/read comparisons. It covers
all original scenarios plus Clear during cooldown, invalid input during context,
Close/Clear/mobile Escape during initial context, cancellation of ordinary search,
replacement-window cancellation, explicit latest during held context, and access
withdrawal during both held context and held search. Historical cancellation
retains bounded authorised message IDs and continuation controls. New realtime
arrival during cancellation does not move the live anchor or lose the draft.

Stable final release command fingerprints confirm no runtime/test source edits
during final typecheck, lint, build or 19-case browser qualification. The existing
reliability run delivered 120 messages over 60 seconds with zero final gaps and
duplicates. The native 30-second unread churn test also reported zero starved tabs
and zero retained controller work. The server search/visibility suite, including
native restricted roles and independent budgets, remains successful.

At 2026-12-21 11:06 UTC the two guarded cleanup audits found zero fixture/user
schemas, temporary roles, client backends, public user relations, prepared
transactions and replication slots across all three disposable databases. Only
`tutorseekers-ts-chat-020a-test`, its one owned anonymous volume and private test
configuration were removed. Five pre-existing containers and four volumes were
preserved; ports 64860, 64794 and 64795 were rebound successfully. No development
or production database was reset or changed by cleanup.

The final commit and remote SHA, draft status and exact-head `application` and
`database-and-smoke` workflow results are recorded on existing PR #15. The branch
is retained and main must not be merged or changed by this ticket.

## Limitations

The original current-room, whole-word/UTC search limits remain. A security event
or uncertain context response deliberately discards historical projections and
requires fresh authorisation; cancellation only preserves currently accepted
state while its authority remains current. Cooldown expiry uses one browser
deadline timer, so a background-throttled tab may re-enable actions later; it
cannot submit early or automatically retry. There is no countdown interval.
