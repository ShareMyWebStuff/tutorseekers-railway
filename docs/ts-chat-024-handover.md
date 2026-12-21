# TS-CHAT-024 · Group chat emoji reactions

Participants can acknowledge a message from its bubble or change their
selection by pressing a badge. The picker uses Radix keyboard navigation,
left and right arrows, Enter, Space and Escape. A check mark and pressed
state distinguish the current participant's choices. Counts are per type.
They cannot be summed to count distinct people. No participant list exists.

| Code | Presentation | Accessible label |
| --- | --- | --- |
| understood | 👍 | Understood |
| love | ❤️ | Love this |
| celebrate | 🎉 | Well done |
| applause | 👏 | Great effort |
| helpful | 💡 | Helpful |
| thinking | 🤔 | Thinking |

The array in `shared/chat-room-reactions.ts` establishes display order.
Extending it also requires a reviewed change to the database constraint.

## Permissions and lifecycle

| Current state | Read counts | Add | Withdraw own |
| --- | --- | --- | --- |
| Eligible adult member, active room, permitted to post | Yes | Yes | Yes |
| Posting mute or posting mode denies sending | Yes | No | Yes |
| Locked or archived room, existing reader | Yes | No | No |
| Platform admin, non-member, invalid session or ineligible account | No | No | No |
| Expired, suspended or inaccessible room | No | No | No |
| Earlier history, blocked author, removed or protected message | No | No | No |
| Feature disabled | No | No | No |

The ordinary chat transaction verifies the actor, account, session,
identity, owner, room, membership, restrictions and admission. The same
rules apply to one's own messages. Tutors require verification and receive
no special privileges. Students and guardians must satisfy the room
audience. Counts include only currently eligible members in the admission
that owns the reaction. The canonical bilateral block set excludes both
hidden originals and hidden reactors. A block with a tutor owner may deny
room access altogether. No hidden total, reactor metadata, case reason or
participant credential is returned.

Leaving, removal and membership restriction retire active rows. Restoration
and rejoining do not transfer or reactivate them. A role change within a
continuous admission preserves ownership but fences older mutation tokens.
Temporary account, verification, block and room restrictions suppress
visibility through current policy. Restoring eligibility can make an
otherwise active selection visible again. An identity that loses its user
link cannot join the eligible set. Posting mutes affect additions only.

## Persistence and concurrency

Migration `042_chat_room_message_reactions.sql` adds the reaction table,
trigger guards, retirement and read/write rate lanes. The primary key is
room, message, identity, admission timestamp and code. Same-room foreign
keys reference the original message and membership. No names or message
bodies are copied. An active-member index supports departure and a routing
index supports realtime. Each admission has at most six rows per message,
including inactive revision tombstones. Storage grows with distinct
historical selections. No materialised count needs repairing.

Writers retain the shared room lock through commit and acquire one
transaction advisory lock per message and reacting identity after canonical
authority locks. This covers the empty first selection and the count of
distinct types across browser tabs. Other actors can proceed concurrently.
The server checks exact generation, restriction revision, admission and
history plus an opaque actor/session, room, message and moderation binding.
The position is the next revision across the caller's own slots. Only a
later change to the requested code invalidates a differing desired state.
Matching state returns `changed=false` without writing or notifying.

Moderation and safeguarding take the exclusive room lock. The database
checks activation under the same lock ordering and rejects conflicting
direct writes. Removal and persisted protected cases retire all active rows
in that transaction, including report upgrades and manual escalation. An
ordinary unprotected report has no effect. Restoration starts without
reactions and the moderation revision rejects commands issued before
removal. The trigger operates independently of both feature flags. It
preserves original content and case evidence. Migration 041 is unchanged.

## HTTP and realtime

Both endpoints use POST, trusted origin, authenticated chat session,
`X-Chat-Context`, bounded JSON, private no-store responses and existing
generic chat errors. Actor and authority come from the server.

| Under `/api/chat-rooms/[roomId]/` | Request | Success |
| --- | --- | --- |
| `reactions` | `{ids}` with 1–200 UUIDs | `{ok,items}` with deduplicated visible targets |
| `reactions/change` | `{messageId,code,selected,revision}` | `{ok,changed}` |

Each target has `id`, `canAdd`, optional opaque `revision` and a sorted
`reactions` array of `{code,count,selected}`. Inaccessible IDs are omitted.
A stale token conflicts. Capacity returns 409 with `REACTION_LIMIT` and the
configured maximum. A 429 includes Retry-After. The controller keeps only
session-scoped deadlines across remounts and never replays a rejected write.
Reads and mutations have independent per-user lanes, separate from message
history and sending. Reactions use the room read budget size for their own
read lane. Feature-off clients issue no reaction requests.

The initial, paged, live and navigated windows use one bounded companion
batch. Keeping this separate avoids charging history for aggregation and
allows reaction-only reconciliation. A current mutation queues PostgreSQL
`chat.room.reactions_changed` in its transaction. Migration 043 separates eligibility changes
from ordinary reaction routes. Removal uses its existing moderation hint.
The internal event carries room, message and a routing UUID alongside its
versioned envelope. The dispatcher merges waiting routes for one message,
retaining up to 256 before requesting existing overload recovery. The
realtime service checks current grants in groups of 256 sessions against
the original and at least one permitted route, then checks subscription,
fence and expiry again. Socket.IO sends `chat:room:reactions-changed` with
only version 1, room ID and subscription ID. No new connection, worker,
sound, unread action, mention replay or message-history fetch is involved.

Ordinary hints coalesce into one read and at most one follow-up. Authority
changes, disconnection or moderation retire the request owner and clear
state. Reconnection refreshes from the database. Reaction controls are
excluded from deliberate unread interaction. The message viewport retains
its anchor or follows the bottom. Preview cards have no reaction controls.
Existing disconnect policy invalidates protected mention credentials.

## Configuration and rollback

```dotenv
CHAT_MESSAGE_REACTIONS_ENABLED=false
CHAT_MESSAGE_MAX_REACTIONS_PER_USER=3
CHAT_MESSAGE_REACTION_LIMIT_PER_MINUTE=60
```

Only the literal `true` enables the service. The maximum accepts 1–6
and fails closed on invalid configuration. The mutation allowance accepts
1–300 per minute and falls back to 60. Follow the [Railway deployment
order and exact grants](chat-production-deployment.md#group-message-reactions-042).
Keep creation off until the migration, grants, preflight and realtime
rollout are complete. Disable web, refresh sessions and then disable
realtime to roll back. Retain the migration, retirement logic and grants.

## Performance and validation

The isolated PostgreSQL 17 / PostGIS fixture used 1,001 members, 10,000
historical messages and 50,000 reactions concentrated on the newest 50
messages. Each carried 1,000 visible selections. Seven production
repository reads per mode gave these local medians.

| Operation | Time |
| --- | ---: |
| Message history with feature off | 17.45 ms |
| Same history with feature on | 18.96 ms |
| Additional 50-message aggregate, including authority checks | 65.52 ms |

History adds zero reaction queries. Each enabled window adds one HTTP
batch with standard authentication, rate and authority checks plus one
aggregate SQL statement. EXPLAIN ANALYZE with buffers showed a bitmap heap
scan of the reaction table keyed by room and message, 1,000 rows per loop.
One target ran in 4.598 ms and 50 targets in 59.221 ms. The permanent test
rejects a sequential scan of the reaction table on this fixture. During
development a join with poor cardinality estimates took 837 ms median.
Testing eligible admissions as a set reduced this cost. Six simultaneous
choices completed in 71.65 ms with three accepted and three capacity
conflicts. A deterministic 100-event same-message burst produced one
running and one queued delivery pass.

Local qualification used Node 24 and disposable databases only. The
following commands exited successfully. Counts include nested tests.
The focused unit suites overlap the full suite.

| Command | Result |
| --- | --- |
| `npm run chat:test:reactions` | 7 passed |
| `npm run chat:test:reactions:db` | 16 passed |
| `npm run chat:test:reactions:browser` | 1 end-to-end case passed |
| `npm run chat:test:messages`, `:live`, `:unread` | 9, 12, 20 passed |
| `npm run chat:test:notifications`, `:moderation`, `:safeguarding` | 16, 21, 1 passed |
| `npm run chat:test:search`, `:replies`, `:mentions`, `:pins` | 71, 73, 19, 17 passed |
| `npm run chat:test:pins:db`, `:pins:browser` | 26, 6 passed |
| Serial integration tests for chat migration, replies authority, deployment preflight and message moderation | 158 passed |
| `npm run` with `chat:typecheck`, `messaging:typecheck`, `realtime:typecheck`, `realtime:client:typecheck`, `deploy:typecheck`, `perf:typecheck` | All passed |
| `npm run lint`, `npm run build`, `npm run realtime:build` | All passed |
| `npm test` | 3,337 passed |
| `git diff --check` and staged equivalent | Clean |

Chromium exercised all six types, badge removal, selection limit, keyboard
focus, two participant perspectives, pinned history, draft, reply,
mention, disconnect, restart, account replacement, protection, moderation,
network failure and cooldown. The final scenario observed 22 reaction
batches and 15 mutation attempts across navigation and recovery. Both
realtime shutdowns released sockets, transports, pools and subscriptions.
Large six-digit counts were simulated for layout. The database benchmark
uses real rows. No production deployment, physical-device testing,
screen-reader session or production-scale multi-browser load test was
performed. Timings are observations on this host. Production latency will vary.

The final fixture audit found zero leftover schemas, temporary roles,
prepared transactions or other clients. Cleanup removed the dedicated
container, its volume and temporary credentials and verified all three
ports could be rebound. Existing containers and volumes were preserved.

## TS-CHAT-024A — Safeguarding withdrawal and reaction window recovery

### CHAT-R53

On the reviewed baseline, Chromium showed an open picker after a protected
report committed against an unreacted message. The database observer saw
zero reaction signals. Migration 042 only notified after updating active
rows. Even when a row existed, the ordinary route check excluded viewers
who could not see its reactor.

Migration 043 keeps the original AFTER triggers, invoker privileges, room
lock order, atomic retirement, remaining-row check and route rotation.
On the first persisted protected transition it queues
`chat.room.reaction_eligibility_changed` with the room and message IDs on
the existing PostgreSQL channel. This covers an insert, a report upgrade
or manual escalation. A rollback cannot deliver the notification. Later
updates to an already protected case do not publish a second reset.
Retirement works with creation disabled. The original message stays under
its existing moderation policy. Migrations 041 and 042 are unchanged.

The bounded dispatcher gives the eligibility check priority and a separate
key from ordinary activity. For eligibility it uses the existing original
visibility lookup, checking the current session, membership, history,
sender block and subscription fence. The presence or visibility of a
reactor is irrelevant. Ordinary counts still require an authorised reaction
route. The client receives `chat:room:reactions-reset` with only version,
room ID and subscription ID. Visibility, posting authority and recovery
changes use this same reset. There is no message ID, identity, route, case,
reason, content or total on the wire to the browser.

The HTTP contract remains unchanged. A protected target is omitted from
the batch, as for other unavailable targets. This avoids introducing a
distinguishable protected state or issuing a mutation token. A readable
body may remain visible after its actions disappear. A user can observe
that eligibility changed but receives no explanation.

A reset immediately clears the current reaction projection and closes any
picker. It cancels request ownership and schedules one authoritative read
subject to the existing Retry-After deadline. Since the hint carries no
message ID, other badges can briefly disappear until that read completes.
The reaction reset alone does not reload history or change the draft,
reply, mentions, search window, read cursor or notifications. Ordinary
reaction hints retain their separate, coalesced refresh behaviour.

### CHAT-R54

The baseline controller validated a delayed response for A against the
current IDs for B. The deferred regression test reproduced `failed=true`
before B loaded. TS-CHAT-024A gave each distinct window a frozen snapshot
of up to 200 IDs and used object identity to distinguish A → B → A.
The validator receives the IDs used for that request. TS-CHAT-024B
refines when an outstanding request can still contribute results.

Navigation aborts obsolete work, drops departed messages and retains only
previously authorised overlap. It preserves the queued refresh timer.
Identical windows within a navigation do nothing. An empty window clears
results and the next nonempty window can load again. Ordinary reaction
hints leave the generation intact, so a successful batch can finish.
Commands are never replayed. An already committed change can still surface
on the next authorised read. Account or room replacement, disconnect,
moderation and authority loss override overlap retention.

### Qualification

The corrected Chromium run observed exactly one eligibility signal for
zero reactions. It verified an open picker closed, a stale option could
not submit, the readable body remained visible and no case information
appeared. A held live response arrived across a pinned jump. The browser
also checked draft, reply and mention continuity and a single recovery
read after the three-second Retry-After deadline. The database suite
verified the real subscription manager delivered the same content-free
reset to a viewer who had blocked the only reactor. Ordinary hints from
that reactor remained suppressed.

| Local check | Result |
| --- | --- |
| `chat:test:reactions`, `:db`, `:browser` | 20 unit, 22 database and 1 Chromium scenario passed |
| `chat:test:pins`, `:db`, `:browser` | 17 unit, 26 database and 6 browser checks passed |
| Moderation, safeguarding, notifications | 21, 1 and 16 browser checks passed |
| Search, replies, mentions | 71, 73 and 19 passed |
| Migration, restricted web role, preflight, message moderation, moderation realtime and live notifications | 177 passed |
| `npm test` | 3,350 passed |
| Chat, messaging, realtime, realtime client, deploy and performance typechecks | All passed |
| Lint, web build, realtime build and diff checks | Passed |

One initial admin pin fixture timed out opening its database connection.
The entire pin database suite passed in isolation with the same limits.
The 1,001-member fixture still used indexed lookups on 50,000 reactions.
Median history times were 31.37 ms disabled and 30.01 ms enabled, with
89.34 ms for the separate heavy aggregate. These measurements include
concurrent local typechecking and should not be used as production targets.

Follow the [043 deployment procedure](chat-production-deployment.md#reaction-eligibility-correction-043).
Mixed-version listeners and browsers cannot guarantee prompt withdrawal.
The feature should stay disabled during rollout. There are no new runtime
grants, dependencies, configuration keys, connections or polling loops.

## TS-CHAT-024B — Continuous reaction refresh and slow-connection resilience

### CHAT-R55 reproduction

At `bb53df2` the request owner depended on the identity of the entire
displayed window. Each incoming message cancelled the pending batch,
including reads for messages that remained visible.

The permanent test in `tests/chat-reactions-window.test.ts` starts with
one loaded message and appends 25 messages at 2,100 ms intervals. It
uses a fake clock, the production controller and deferred 2,200 ms
responses for the exact original IDs. The first append starts the
52,500 ms measurement. Counts exclude the initial load. A completion
means the live owner received a valid response. Late results after
cancellation do not count.

| During input | Reviewed version | Corrected version |
| --- | ---: | ---: |
| Batch reads started | 25 | 23 |
| Completed | 0 | 22 |
| Cancelled | 24 | 0 |
| Peak active reads | 1 | 1 |
| Messages displayed | 26 | 26 |
| Messages with projections | 1 | 25 |
| Messages with projections after settling | 26 | 26 |

The first new projection appeared with three messages displayed.
The final outstanding read completed without another start, bringing
total completions to 23. With 500 ms and 7,400 ms responses, 26 and 20
messages respectively had projections during input. Both settled at
26 with zero cancellations. These are deterministic scheduling results.

### Request ownership and withdrawal

- The controller fixes the room, authenticated context and session scope.
  Each authorised subscription starts a fresh lifecycle. A unique request
  owner is checked after transport, after decoding and on failure or timeout.
- Reads retain their original IDs. Each continuously displayed ID keeps a
  token across compatible appends, older pages and trims. Leaving and later
  returning creates a new token. The client validates the whole response
  against the original batch before applying it. Only surviving tokens
  accept results. An omitted item loses its controls and revision.
  Items outside that scope keep their current projection.
- The workspace supplies an explicit historical navigation revision.
  Navigation, return to live history and disjoint replacements retire
  obsolete owners even in A → B → A sequences. Already authorised overlap
  can remain when safe. An admission or visibility reset, loss of retained
  access or change in posting capability restarts ownership even with
  identical IDs. Disconnect, moderation, eligibility reset and account or
  subscription replacement still clear protected state immediately.
- One active request and one pending refresh suffice. New arrivals retain
  the first scheduled deadline. The trailing read uses the latest window.
  The current and in-flight snapshots each hold at most 200 IDs. Matching,
  filtering and replacement are linear in batch size. There is no polling,
  extra socket, history reload for a reaction hint or new database work.
- A selection supersedes a pending read. Appends keep a pending write busy
  while its target survives. Acknowledgement triggers a fresh projection.
  Loss of the target retires its UI owner. A write may already have committed
  on the server, so the client never automatically replays it. Read and
  write Retry-After deadlines remain independent across window changes.
  Withdrawal clears controls even during a cooldown.

The existing ten-second request timeout still applies. Continuous delivery
requires successful responses and at least one continuously eligible target
per batch. A timeout, server throttle or lost access can delay reconciliation.

### Local validation

Chromium held two consecutive live responses and the trailing batch.
Two new arrivals required three reads in total with zero cancellations.
A third arrival during a held write acknowledgement left the selection
pending until confirmation. The browser verified the selected badge,
draft, reply, mention, scroll position and unread count. It also checked
safeguarding withdrawal, a delayed response across pinned navigation and
recovery after throttling.

| Check | Result |
| --- | --- |
| `npm test` | 3,364 passed |
| Reaction and pin unit suites | 33 and 17 passed |
| Search, replies and mentions | 71, 73 and 19 passed |
| Reaction and pin database suites | 22 and 26 passed on disposable PostGIS |
| Reaction, pin, live, message and unread browser suites | 1, 6, 12, 9 and 20 passed |
| Chat, messaging, realtime, realtime client, deployment and performance typechecks | Passed |
| Lint, Next.js build, realtime build and diff checks | Passed |

The first pin browser run passed its scenarios but reported an aggregate
cleanup error while the full unit suite was running. All three logged
realtime shutdowns completed. The runner did not identify the failed
cleanup step. An audit before the isolated rerun found no remaining chat
schemas, live roles or client connections. The full pin browser suite
then passed in isolation with unchanged timeouts and assertions.

## Manual acceptance

- Enable both services in staging. Confirm a member can choose all six
  types in turn, remove a badge, reach the maximum and react to their own
  message. Verify the other participant sees only their own selected state.
- Use Tab, arrows, Space, Enter and Escape. Check focus return, a screen
  reader, reduced motion, touch targets, long links and six wrapping badges
  at 320, 375, 768, 1280 and 1920 pixels.
- Check older history, a reply target, a mention draft and pinned navigation.
  Confirm reacting does not send a message or move the read cursor.
- Try a muted participant, a blocked peer, a new admission and an admin.
  Confirm the original and counts follow each viewer's permissions.
- Disconnect, make a change elsewhere and reconnect. Remove and restore an
  original. Escalate an ordinary case with creation disabled. Re-enable and
  verify retired reactions stay absent. Check logs for clean shutdown.
