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
`chat.room.reactions_changed` in its transaction. Protection groups retired
rows under one random route. Removal uses its existing moderation hint.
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
