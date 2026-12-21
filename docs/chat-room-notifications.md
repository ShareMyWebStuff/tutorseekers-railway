# Group chat notifications

Administrator safeguarding awareness now reuses this owner, foreground tab
coordination and viewport. Its workload badge and case-age reminders are independent
of ordinary group unread/preferences and never mark messages read. Only opaque
change claims use the existing tab channel; protected counts remain inside the
authenticated summary/controller. See [safeguarding alerts and configuration](chat-room-moderation.md#administrator-alerts-and-case-age-reminders-ts-chat-018).

Safeguarding card validity is checked from its typed kind on every authoritative
summary, independently of the new-card throttle. Reminder queue reconciliation uses
accepted eligibility transitions rather than total counts alone. Exhausting the
automatic retry budget preserves the latest Retry-After deadline for manual,
realtime and focus recovery; no cross-tab payload or delivery guarantee changes.
An initial temporary summary failure also retains a recovery requirement: its
first successful read reconciles an already bound reminder queue without
presenting historical investigations as new alerts. A queue opened after that
recovery uses its normal initial read, avoiding a duplicate request.

TS-CHAT-013 adds account-private in-app alerts, optional original Web Audio tones and persistent global/room preferences. Private messages, external browser push and email keep their independent settings and delivery. There is no notification inbox, external provider, recipient outbox or additional socket.

## Message moderation integration (TS-CHAT-014)

Notification eligibility excludes currently removed messages. A content-free, current-authority `chat:notification-withdrawn {version:1,roomId,messageId}` withdraws only that target's contribution from visible aggregation, pending cards and the bounded foreground ownership buffer. Other eligible contributions retain their state; presentation does not mark anything read. Ordinary reporting, assignment, notes, escalation, resolution and restoration do not become new-message notifications. The moderation queue has its own protected outstanding-case count.

Protected case metadata and audited evidence use the separate [moderation workflow](chat-room-moderation.md). Report text, reporter identity, original evidence and moderation reasons never enter ordinary notification frames, cross-tab coordination or message previews. Removal hints remain limited to viewers who could access that target under current original-history, bilateral-block and session policy.

Before setting `CHAT_ROOM_MODERATION_ENABLED=true`, apply additive migration 031 and reviewed grants and update all serving web/realtime message, unread and notification readers. Mixed-version readers could otherwise return removed content. A rollback must retain compatible removal filtering and persisted moderation/audit state; disabling new moderation writes alone is insufficient. The TS-CHAT-013 rollout below describes its original notification-preference scope.

## Preferences and authority

Account settings offer group notifications (default on), sounds (default off), and generic content (default) or the authorised room name. Alerts never contain a message body or sender name. Workspace notification controls offer inherit, explicitly enabled, one/eight/24 hours, seven days or indefinite mute. Unmute restores inherit. Joined cards and the workspace show the current mute state; dated mutes display the localised expiry.

The canonical decision order is current session/account safeguarding, current membership/room permission, message admission boundary and bilateral author blocking, global enabled, room mute, active viewing, deduplication/flood controls, then presentation/sound. Room enabled cannot override globally disabled. Muting, dismissing, enabling and disabling never change a cursor, membership, message delivery, unread count, occupancy or typing consent. Enabling does not replay historical messages.

Migration **030_chat_room_notification_preferences.sql** adds lazy `account_group_notification_preference` and `chat_room_notification_preference` rows. Absence means enabled, silent, generic and inherit. Primary/foreign keys, allowlist checks, database-managed revisions/timestamps and own-row locking enforce safe changes. Optimistic revisions detect another device's write. Repeated unchanged choices are no-ops; a temporary mute retry with an obsolete revision conflicts instead of extending its deadline. A new deliberate mute duration with the current revision sets a new expiry from the database clock. Preference changes establish a fresh optional-alert timestamp baseline; a queued message from a preceding disabled/muted period cannot replay after re-enable or automatic expiry. No per-muted-room server timer or account/room cartesian backfill exists.

Room settings belong to the database admission timestamp, never just a reusable membership row. Leaving/removal/restriction/suspension hides preferences and suppresses delivery while access is unavailable. A genuine leave/rejoin/new admission resets to inherit; an old token cannot write the replacement membership. Role changes or access restoration preserve choices only while the admission timestamp is unchanged. Restoring a restricted membership through a new admission resets its preferences. Restriction/generation tokens still fence stale requests. Locked or archived historical reading follows existing canonical permission; no new message may be posted there. Room suspension, expiration, invalid owner eligibility and account suspension deny delivery. Room/member deletion cascades their preferences; account deletion cascades the global row and the identity-unlink trigger removes private room preferences while retaining historical membership/authorship. Ordinary preference deletion cannot reset a continuous admission or defeat revisions.

## HTTP contracts

All operations use current Better Auth identity and the repository's transaction, session, origin, body bound, CSRF, durable rate-limit and private/no-store response conventions. Account/session ownership is derived on the server. Current canonical adult/tutor policies apply; administrator status does not grant other users' settings.

| Operation | Payload/result |
| --- | --- |
| `GET /api/chat-rooms/notifications/preferences` | `{ok:true,preferences:{enabled,sound,content,revision,serverNow}}` |
| `PATCH` same | Exact `{enabled,sound,content,revision}`; same result |
| `GET /api/chat-rooms/notifications/preferences/rooms?rooms=...` | At most 100 unique UUIDs; `{ok:true,rooms:[...]}`; inaccessible rooms omitted |
| `GET /api/chat-rooms/[roomId]/notifications` | Own currently authorised preference plus a server-issued context |
| `PATCH` same | `X-Chat-Context` plus exact `{revision,mode,muteFor?}`; own updated preference |

Room DTOs contain `roomId,mode,muteUntil,muted,revision,context,serverNow`. Modes are `inherit`, `enabled`, `muted`; permitted durations in seconds are 3600, 28800, 86400, 604800. Missing duration with muted means indefinite. The server calculates mute eligibility against UTC; a client's date only formats the result. Expected account/session headers prevent stale signed-in requests crossing an account switch. Errors are structured, bounded and contain no raw SQL or inaccessible preference state. Settings keep unsaved choices after temporary failures and require explicit conflict recovery.

## Realtime delivery

Only validated committed `chat.room.message_created` signals enter the independent notification publisher. The existing `chat:unread-changed` event remains exactly `{version:1,reset:boolean}` and does not imply a new message. Initial loads, history, reads, preferences, memberships, reconnects, blocks, typing and occupancy produce no new-message alert.

A fixed 30ms batch captures up to 32 distinct message IDs and 1000 connected accounts per database statement. One set-based SELECT reuses canonical room-read and bilateral-block SQL, checks current preferences, exact connected valid sessions, admission/history boundaries and self exclusion. There is no per-recipient query, recipient persistence or preference cache. Message freshness is bounded to ten seconds; a socket's ready-activation baseline excludes older messages. Listener recovery discards pending optional alerts; durable unread reconciliation recovers offline/missed messages.

The version-1 account-private `chat:notification` payload contains only `roomId,messageId,sequence,roomName,sound,issuedAt,expiresAt,authorityExpiresAt` plus version. Generic mode has null roomName. Six-second ingress freshness and a maximum 30-second authority limit are distinct from the six-second presentation window. Room/session expiry bounds authority even while dismissal is paused. Versioned `chat:notifications-reset {roomId:null|UUID}` clears pending and visible presentation. Preference changes have a distinct internal `chat.notifications.preference_changed` envelope with only affected account/room routing; no setting, sender or body is published. All internal envelopes retain strict 2048-byte UTF-8 validation.

A fresh SELECT is the authority linearization point; subsequent confirmed PostgreSQL signals fence pending and running publication. This is not atomic with an unobserved later database commit. Security fences run before ordinary dispatcher admission. Exact preference/membership changes cancel only their captured subject, preserving other viewers' safe progress. Room/account/block/session uncertainty and listener outages conceal potentially affected state. Account/owner, exact-session and room dependencies scope withdrawals to known affected viewers; unrelated activity emits no notification frame. Broad listener recovery exposes no room identifier. Delayed pre-withdrawal database responses cannot restore a fenced alert. Every later batch checks current authoritative state; confirmed preference updates affect all subsequent device eligibility. Notifications are optional best-effort transport, with bounded idempotence rather than an exactly-once promise.

## Presentation and browser coordination

A focused visible eligible tab suppresses alerts for its currently authorised conversation, both at the latest messages and while reading older history. Older-history readers retain the existing new-message control without scrolling. Elsewhere on the site or in another room, eligible alerts are allowed. Hidden/unfocused tabs drop alerts rather than queuing historical toasts or advancing reads.

At most three cards are visible. Same-room events aggregate on a fixed six-second window; continuous input cannot postpone its deadline. Per-room pacing, bounded pending rooms and a generic overflow summary prevent one busy room monopolising capacity. Counts describe observed eligible events, never the global unread count. Notifications preserve keyboard focus and use a bounded region in document flow below the site header, above main content; they never overlay room navigation or composer controls. Active-conversation suppression keeps alerts from interrupting that conversation's reading flow. Keyboard/pointer interaction pauses ordinary dismissal within the verified authority deadline; dismiss never reads, and Open chat uses existing authorised navigation/read visibility.

Both supported Web Locks and BroadcastChannel are required for supplementary presentation. Account-scoped Web Locks select a visible focused tab and release ownership on hiding, blur, logout or close. BroadcastChannel shares only opaque dedupe IDs and a bounded remaining sound cooldown, never names, message contents, settings or credentials. A supported, already authorised foreground tab may hold up to 32 events for a fixed maximum one-second ownership handover; actual grant drains through the same eligibility/dedupe path. Blur, hidden state, access reset, expiry or account/session loss cancels that buffer. Overflow removes unprovable numeric wording. No background history is queued. Ownership recovery is bounded; state is cleared on logout/account switch. Unsupported coordination safely suppresses optional alerts/sounds while durable unread and messages work. Independent browser contexts/devices may each display their own eligible alert; preferences are authoritative across all devices. No browser tab owns server message delivery.

Sound rechecks current focused/visible eligibility at the point of claiming its allowance. Failed or not-yet-unlocked playback does not consume the presentation allowance; partial graph failures disconnect allocated nodes. Sound is unlocked only by an actual user interaction, uses a short original generated tone, obeys mute/active-viewing/global settings and is limited to once per ten seconds per coordinated browser account. Autoplay/audio failures are silent and never affect messages. No sound accompanies historical loading or reconciliation.

Publisher limits are 512 pending IDs, 4096 recent dedupe IDs, 4096 user-room authority records with three reverse indexes, 512 combined account/session/room/membership pending security markers plus at most 512 captured-pass fence entries, 32 messages per query and 1000 accounts per slice; publication yields between bounded chunks. Presentation retains at most three visible, 32 pending, 1024 dedupe records and 128 room watermarks, with bounded per-room pacing. Counts switch to generic wording when exact observed uniqueness cannot be proven after capacity eviction. Presentation and tab timing use a monotonic clock; a conservative server-clock upper bound includes the full preference-response roundtrip, preventing response transit or a client wall-clock change extending paused authority. Shutdown cancels timers, listeners, queued work and audio resources. Overload or missed optional events recover through durable unread, never replayed toast history.

## Deployment and rollback

1. Back up normally and apply additive migration 030 using the intended migration principal, with the new web grants in the same controlled change before returning traffic to a restricted web principal. Historical migrations remain unchanged. This adds a distinct event; old strict listeners ignore/reject that optional event without changing any old contract. Keep preference writes unavailable until compatible realtime consumers are ready.
2. Grant realtime SELECT on new preference decision columns (including revision and updatedAt), `chat_room.name` and `chat_room_message.createdAt`, in addition to existing grants. It needs no preference writes, message bodies or private read cursor. Web needs existing authentication/domain privileges plus SELECT/INSERT/UPDATE on the preference tables, DELETE on room preferences for admission replacement, and execution of the new invoker functions. Preserve existing grants.
3. Roll out compatible realtime consumers, verify `/ready`, then roll out web. Current readiness checks include the new required metadata/grants. Preserve migration 029's previous listener compatibility requirement independently.
4. Build web with the intended `NEXT_PUBLIC_REALTIME_URL`. Test builds reserve isolated loopback ports and must be rebuilt for the intended environment.

For rollback, stop new preference writes by restoring compatible web, then restore compatible realtime. Preserve additive tables, preferences and migration history; do not reset mutes or read cursors or replay messages. Older binaries have no group in-app notification feature; unread/messages remain independent. A later rollback migration must be separately reviewed rather than deleting historical migrations or persisted consent choices.

Run `npm run chat:test:notifications` and `npm run chat:benchmark:notifications` only with the existing guarded disposable PostgreSQL/browser environment. The [handover](ts-chat-013-handover.md) records actual commands, measured limits, three browser executions, cleanup and review findings. Synthetic benchmark clients do not establish production scalability or external browser push delivery.

## Replies

A reply is one accepted room message. Its authored body uses existing unread,
notification eligibility, active-room suppression, mute and deduplication rules.
There is no separate reply notification. Original-message text and identity are
not added to notification payloads, tab channels, push or email. Quoted navigation
does not advance read state. See [TS-CHAT-021](ts-chat-021-handover.md).

## Mention notifications

The notification reader uses the distinct recipients on each committed message.
Account disablement, active-room suppression and room mutes take precedence.
Inherit and all messages permit either kind. Mentions only permits a direct
selection in the newly authored message. Timed mutes over mentions only retain
that mode at expiry. Unread behaviour is independent.

Ordinary private events retain version 1. A direct mention uses version 2 with
the same fields and exactly one extra field `kind: "mention"`. Older parsers
discard this optional alert. Room events carry no targets. One contribution per
message drives deduplication, aggregation and withdrawal. The presentation uses
mention wording while a known contribution survives. Ambiguous overflow falls
back to ordinary wording. The foreground tab owns presentation and sound.
See [deployment](chat-production-deployment.md#room-mentions).
