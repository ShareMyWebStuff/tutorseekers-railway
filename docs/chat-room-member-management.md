# Room member management, restrictions and posting mutes

This guide describes the combined TS-CHAT-015A/B/C implementation and its deployment boundaries. The current qualification verdict, executed commands, defects, browser investigations and measured results belong in [TS-CHAT-015D handover](ts-chat-015d-handover.md). Earlier [A](ts-chat-015a-handover.md), [B](ts-chat-015b-handover.md) and [C](ts-chat-015c-handover.md) handovers retain their original validation epochs; their historical results are not substituted for D qualification.

## Management routes and actions

Authorised managers open **Manage members** from the existing administrator room detail, tutor-owned room detail or room conversation:

| Surface | Route |
| --- | --- |
| Administrator | `/admin/chat-rooms/[roomId]/members` |
| Tutor owner | `/tutor/chat-rooms/[roomId]/members` |
| Room moderator | `/chat-rooms/[roomId]/members/manage` |

The shared dashboard supports submitted display-name search, membership-status and room-role filters, deterministic ordering, bounded pagination and member details. Pages default to 25 members and cannot exceed 100. Counts include only the authorised filtered population. Bilateral blocks, protected targets and approved display-name projection apply before search, counts and pagination; this interface is not an account/contact directory. Owner is derived from the room relationship, rather than another stored membership role.

The existing detail dialog offers currently permitted **Remove member**, **Restrict member**, **Ban member**, individual **Clear restriction**, eligible **Reinstate member**, **Mute posting**, **Extend posting mute**, **Review posting restrictions** and individual **Unmute posting** actions. Reasons and explicit confirmation are required. Search/filter choices survive successful actions; pagination is retained when its anchor is still valid or explicitly reset after a stale anchor. A conflict reloads current state and never automatically repeats a destructive action. Desktop/mobile controls use the same permissions and confirmations.

## Authority and protected information

The sole authority order is `platform_admin > room_owner > room_moderator > room_member`. [Canonical permissions](../src/lib/chat-rooms/permissions.ts) and the current transaction context decide every request; displaying an action or possessing an opaque reference never authorises a mutation.

| Current actor | Management and action scope | Ordinary room participation |
| --- | --- | --- |
| Platform administrator | Applicable metadata oversight and canonical moderation; compulsory ownership, self-target and protected target invariants still apply | Administrator role alone does not grant conversation bodies, history or participation |
| Eligible tutor owner | Own currently eligible active rooms; applicable ordinary-member/moderator targets; cannot override administrator restrictions | Current account, owner eligibility, membership, audience and block policy remain required |
| Current room moderator | Their authorised active room; eligible ordinary targets; no owner, peer moderator, self or higher-authority override | Same canonical read/participation conditions as other eligible members |
| Ordinary adult student/parent or guardian | No manager directory, detail inspection or sanctions | Only their independently authorised rooms; a guardian relationship does not admit a child or grant room access |
| Former moderator | No manager powers solely from previous status | Ordinary current membership may still permit participation |
| Removed, restricted, banned or departed member | No powers from the withdrawn membership | No ordinary room history, sending, occupancy, typing, unread or room-notification eligibility |
| Posting-muted member/moderator | Membership role and otherwise valid management authority are retained | Authorised reading, incoming messages, unread/read advancement, occupancy, permitted peer typing and reporting remain; new sending and typing publication are denied |
| Suspended, retired, under-18, unknown-age, expired/revoked-session or anonymous actor | Current authentication and safeguarding checks deny operations as applicable | No stale actor, cached allow decision or relationship bypass grants access |

Membership restriction details expose permitted layers and only a safe indication that a higher-authority layer exists. Posting status exposes effective availability/expiry; management layer inspection remains permission-filtered. Confidential notes, imposing identities, reporter identities, safeguarding evidence, private read positions and other accounts' notification preferences do not form part of member list/detail responses. Deleted targets use the approved **Former member** presentation; only the existing applicable deleted-member removal operation is available.

Nine approved reason codes reuse B validation. Other requires explanatory notes; notes are bounded to 2,000 Unicode code points and invalid database text is rejected. Safeguarding reason selection is administrator-only. Protected reasons/notes are retained in a dedicated protected operation receipt, not generic audit metadata, application logs, ordinary GET projections or realtime frames. This feature adds no browser evidence-history/notes-inspection endpoint. Message-case investigation remains the separate, explicitly audited [TS-CHAT-014 authority](chat-room-moderation.md).

## Two independent restriction lifecycles

Membership access restrictions use the established independent authority layers in `chat_room_restriction`. Effective severity is **banned > restricted > removed**, independently of imposing authority rank. An administrator removal does not erase a moderator ban. Clearing selects one exact current layer/version; every other active layer remains effective. A lower authority cannot weaken a higher layer, relabel its historical authority or bypass it through invitations, applications, a role change or a fresh join.

Final reinstatement repeats current manager/session, target account/age/messaging/audience/verification, owner, bilateral block, room lifecycle/expiry and capacity checks. A legitimate restoration creates a new generation and continuous admission/history boundary, and former moderator authority is reset to ordinary membership. Messages, reports and audit evidence remain immutable. A last-slot capacity race or suspended room leaves the restriction intact. Voluntary departure remains a separate self-directed action, rather than administrative removal.

Posting mutes use `chat_room_posting_mute`, independently of membership access restrictions and personal notification muting. A posting mute leaves active membership, capacity occupancy, role, admission/history, read cursor and saved notification preferences unchanged. It applies only to its protected identity and room, surviving leave/rejoin, removal/reinstatement and role changes. It never bans an account or changes private-message permission.

Three durable authority slots are supported. Applying or extending changes only the acting manager's own authority slot; an authorised higher manager may explicitly revoke an applicable lower slot or impose their own. Extension must actually increase duration and cannot silently shorten an active layer. Any active indefinite layer makes the effective mute indefinite; otherwise the latest active expiry wins. Expired/revoked layers do not contribute. Clearing one layer does not clear the others, and expiry/clearance never grants permissions otherwise denied by a ban, lock, posting mode, suspension or safeguarding condition.

Durations are a strict server allowlist: **5 minutes, 15 minutes, 1 hour, 8 hours, 24 hours, 7 days and indefinite**. PostgreSQL calculates UTC expiry from a duration option. Active means `expiresAt > database_time`; equality is expired. Correctness does not depend on a live expiry worker, cleanup job, browser clock or per-mute server timer. Historical authority and protected action evidence survive actor demotion and retirement.

## Transactions, message enforcement and idempotency

[The shared transaction boundary](../src/lib/chat-rooms/transactions.ts) pins the current actor/session, sorted account/profile/identity dependencies and room before the operation. Target account lookups are rechecked under those locks, so promotion, retirement, ownership eligibility and room lifecycle cannot cross a previously authorised action unnoticed. Existing room locking orders membership sanctions, posting mutes and new message inserts. Deadlock/serialization recovery is bounded by the existing transaction policy.

Member references separately bind generation, continuous admission, restriction revision and member version. Action capabilities additionally bind actor/session, room, current manager authority, intended action and exact authority-layer version; posting actions bind the complete persisted mute-slot revision. Current policy is resolved again at mutation time. Changed admission, target state, actor authority or competing layer changes conflict safely.

Canonical mutation, mandatory audit, protected receipt and PostgreSQL invalidation commit in one transaction. A required audit/receipt failure rolls back all of them. Actor/operation uniqueness and a request fingerprint make an identical uncertain-response retry idempotent; a changed payload or superseded result cannot become a new confirmed action. Protected receipts supplement existing canonical audits rather than duplicating the membership lifecycle. B's original membership-action receipt constraints remain stricter than posting-only receipts, which correctly leave member generation/version unchanged.

All group-message creation paths are covered by the canonical effective posting check and migration 033's early INSERT guard. A room-tuple no-op update by mute writes makes old repeatable-read send snapshots serialize instead of missing a newly committed mute. It preserves room configuration, version, timestamp and sequence and emits no ordinary configuration change. A legitimately committed earlier message remains valid; new content cannot cross an already committed mute decision.

An authorised identical replay of a previously committed message creates neither another message nor another notification. Original admission/body/idempotency rules still apply; an uncommitted retry remains denied while muted. Removed-message replay uses the canonical tombstone projection rather than returning the original removed body. Original message UPDATE/DELETE protection remains unchanged. [Message moderation](chat-room-moderation.md) and private messaging remain independent.

## Realtime, reading and recovery

Migration 029 emits exact internal `chat.room.membership_changed` subjects for ordinary membership changes. Withdrawal immediately fences that account's room authority, typing, occupancy, unread and notifications; unrelated authorised viewers retain progress. Retired or oversized subjects retain the existing bounded conservative room-fence fallback. Incoming ordinary messages, unread reconciliation and membership-only hints are distinct events.

Migration 033 adds minimal internal version 1 `chat.room.posting_changed` routing. It carries exact room/account metadata and existing envelope fields, never notes, reason, duration or moderator identity. At receipt, compatible realtime code fences old positive posting decisions and current typing publication, then rechecks authority. It preserves read membership, occupancy participation, unread and independent notification authority. A muted viewer may continue receiving authorised peer typing. An oversized internal subject uses the existing bounded conservative fallback rather than silently losing a security fence.

The existing authenticated Socket.IO connection, PostgreSQL listener, bounded dispatcher and shared permission-expiry heap are reused. No additional socket, message broker, per-typing-event database query or per-member list query is added. Shutdown releases owned queues, listeners, subscriptions, scheduler work and timers. [Notification preferences](chat-room-notifications.md) remain admission-scoped and independent; a posting mute does not turn them off, mark messages read or replay alerts when cleared.

TS-015D-15 preserves pending room-subscribe acknowledgements across membership and other security revision changes on the same current connection/subscription. At most 12 requests are retained across running and queued work. Fresh authority is required after invalidation; an older running lookup cannot grant a later request, and each positive result repeats the current identity, revision, health and expiry checks. Replacement, departure, disconnect and shutdown retire callbacks exactly once after removing their owned state. Temporary lookup/join failures and queue rejection do not discard unrelated later or already-running requests. The [permanent acknowledgement tests](../tests/realtime-room-admission-acknowledgements.test.ts) cover fresh allow/deny, repeated invalidation, reentrant callbacks, overload and complete cleanup without changing admission or lifecycle limits.

TS-015D-18 gives current security, owned subscribe acknowledgements and due finite posting-expiry checks bounded priority over ordinary message permission fan-out. At most three urgent starts precede the oldest ordinary start while both classes are waiting, preserving FIFO within each class and progress across rooms. The existing queue and four-worker default remain unchanged; all results still require fresh current authority. [Permanent scheduling tests](../tests/realtime-room-scheduling.test.ts) cover targeted denial, posting-only read retention, reconnect admission, expiry and continuous urgent demand.

TS-015D-19 prevents ordinary queue overflow from withdrawing a still-valid occupancy/typing grant. Preservation requires an exact current healthy joined view, no pending acknowledgement or security fence, and valid session, room and posting deadlines. Deferred work keeps its first deadline and force debt on that view in the existing source expiry heap; freed queue slots admit due work in bounded turns before later fan-out. Critical, initial, expired and unhealthy work remains denied until current authority is confirmed. [Permanent overload tests](../tests/realtime-room-overload.test.ts) cover fixed-order tail/smaller-room progress, expiry, health recovery and shutdown without increasing queue, connection or lease limits.

TS-015D-07 corrects final retirement of the [shared client port](../src/lib/realtime/client.ts): clear authentication, close its dedicated public Engine.IO connection, then logically disconnect and remove listeners. The old order could queue a namespace DISCONNECT after an offline hint and strand the native WebSocket close behind that new write. Dedicated connection ownership preserves independent peers; heartbeat limits, connection policy and dependencies are unchanged. The measured correction covers fully upgraded WebSockets with an initially empty write buffer. It does not establish a new guarantee for pre-existing buffered data or polling/upgrade transitions.

The participant workspace preserves its authorised conversation, reading position and unsent draft while disabling sending, send shortcuts and retries that could create new content. Typing stops. Effective status/expiry is announced accessibly with localised display times. One bounded client timer reconciles against authenticated server timing, with at most one bounded follow-up; local expiry never grants permission. Old callbacks cannot clear an extension/replacement mute. Recovery never sends a draft or starts typing automatically.

Focus/visibility, reconnect, current session and relevant authorisation signals trigger revalidation. Confirmed access loss clears protected conversation/action state; temporary failure preserves only permitted same-account recovery state and stays disabled until authority is confirmed. Management owners are keyed by account/session scope and room, fence ignored-abort responses, retain at most one bounded page/detail and clear action data on withdrawal. The optional realtime-disabled configuration cannot promise immediate remote withdrawal in a continuously focused tab; every server operation remains authoritative.

## Database dependencies and minimum grants

Apply **every** pending migration through the existing transactional migration runner; do not cherry-pick these files or edit historical SQL. The relevant boundaries are:

| Actual migration | Dependency and responsibility |
| --- | --- |
| `017_chat_room_foundations.sql` | Canonical room/member/message/audit structures; subsequent 018/021 corrections and 025–028 live/privacy/unread foundations remain required |
| `029_chat_room_member_unread_invalidation.sql` | Replaces existing publication functions with precise membership routing; compatible listeners must understand the new subject before live writes resume |
| `030_chat_room_notification_preferences.sql` | Adds admission-scoped preferences, guards, targeted preference notifications and corresponding consumer grants |
| `031_chat_room_message_moderation.sql` | Adds case/report/action/removal state; every serving reader/replay and notification consumer must enforce removal visibility before moderation writes |
| `032_chat_room_member_moderation_operations.sql` | Adds protected append-only member-operation receipts, canonical audit references and idempotency evidence |
| `033_chat_room_posting_mutes.sql` | Adds identity-bound authority slots, effective partial index, message guard, targeted posting notification and additive posting actions in B receipts |

Existing grants for authentication, room/account/identity locking, membership/restriction operations, audit INSERT and reviewed invoker functions remain necessary. These are **additional** grants, not a complete application-role bootstrap:

```sql
-- Substitute the established deployment roles; do not use the migration owner
-- as the long-running application or realtime principal.
GRANT SELECT, INSERT ON chat_room_member_moderation_operation
  TO application_management_role;
GRANT SELECT (id, "roomId", "actorIdentityId", "targetIdentityId", "eventType")
  ON chat_room_audit_event TO application_management_role;
GRANT SELECT, INSERT ON chat_room_posting_mute
  TO application_management_role;
GRANT UPDATE ("imposedByIdentityId", "expiresAt", "reasonCode", "revokedAt", "revokedByIdentityId")
  ON chat_room_posting_mute
  TO application_management_role;
GRANT UPDATE ("nextMessageSequence") ON chat_room
  TO application_management_role;
GRANT EXECUTE ON FUNCTION chat_room_guard_member_moderation_operation(),
  chat_room_guard_posting_mute(), chat_room_guard_posting_message(),
  chat_room_live_posting_changed() TO application_management_role;

GRANT SELECT ("roomId", "identityId", "expiresAt", "revokedAt")
  ON chat_room_posting_mute TO application_message_writer_role,
  application_realtime_role;
GRANT EXECUTE ON FUNCTION chat_room_guard_posting_message()
  TO application_message_writer_role;
```

The management-only room column UPDATE is required by the physical serialization fence even though the sequence value is not changed. Message writers already need their established sequence allocation permissions. A dedicated B-only manager principal with configuration-column UPDATE alone is insufficient. Realtime needs only the four mute decision columns, never imposing identities, reasons, protected receipts, original message bodies or new mutation privileges. Existing non-message INSERT-only audit writers retain their original plain INSERT behaviour and do not acquire new audit SELECT requirements.

Grant no DELETE/TRUNCATE on posting-mute state and no UPDATE/DELETE/TRUNCATE on append-only audit/receipts. Public access is revoked in the additive migrations. Keep normal roles separate from migration ownership and verify actual query/column access, including explicit denied protected columns. Existing restricted writer and realtime tests are permanent grant evidence; environment-specific role names and prior grants require operator review.

## Combined Railway deployment and rollback

The current operational procedure and read-only verification commands are in the [controlled deployment runbook](chat-production-deployment.md). The compatibility evidence below explains that procedure.

**TS-015D-01 — medium operational finding:** numerical migration order or the existing web Pre-deploy Command alone does not provide a safe rolling multi-service upgrade. The repository's `scripts/migrate.mjs` applies every pending SQL file transactionally under an advisory lock; it does not stop older web/realtime services. Latest realtime readiness requires 033 once chat tables exist, older strict listeners cannot route new membership/posting events, and pre-031 web readers can return removed originals. The safe combined path is an explicitly controlled maintenance/drain, not a claim of a compatible arbitrary rolling deployment.

No deployment, production migration, credential change or Railway setting change is executed by qualification. For an authorised later rollout:

1. Review the actual installed migrations, running binaries, roles and pending schema changes; back up through existing operational procedures. Keep `CHAT_ROOM_MODERATION_ENABLED=false` and `CHAT_ROOM_POSTING_MUTES_ENABLED=false`. Those flags disable new feature writes; they do not erase existing removals or mutes and do not disable every older membership route.
2. Drain/stop **all older web read and mutation traffic and realtime consumers** using the existing maintenance procedure before running pending 029–033 migrations. Pausing only moderator buttons is insufficient: ordinary joins/departures can emit 029 events and old readers remain unsafe for existing removals. Do not let an automatic web pre-deploy migration run while incompatible instances still serve traffic.
3. Run the normal migration command with the intended migration principal, without `--reset`. Apply reviewed web/manager/realtime grants in the same controlled window. Preserve all existing messages, preferences, restrictions, mutes, evidence and migration history. Numeric order is necessary but does not replace service compatibility orchestration.
4. Check installed migration names, enabled immutable-message/membership/audit/removal/posting guards, targeted notification triggers and actual restricted-role queries. In particular verify `chat_room_posting_mute_guard`, `chat_room_000_posting_message_guard` and `chat_room_posting_mute_changed`, plus 030/031 prerequisites and B receipt guard. A disabled/missing enforcement trigger is not an acceptable deployment state.
5. Start/drain to only compatible realtime instances, verify `/ready` and the live PostgreSQL notification subscription, then deploy every compatible web reader/writer and rebuild with the intended `NEXT_PUBLIC_REALTIME_URL`. Keep the existing authentication secret stable. Check ordinary history, removed-message replay, current posting denial, exact multi-session invalidation and allowed incoming/read paths using controlled authorised accounts before opening traffic.
6. Enable moderation and posting controls only after every applicable reader, creation path and realtime consumer is compatible and verified. Reopen normal traffic deliberately; confirm fixed-bound renewal, authority recovery and resource health. A partial rollback must not reintroduce an incompatible reader or typing publisher.

The checked-in [realtime Railway manifest](../railway.realtime.json) builds `npm run realtime:build`, starts `npm run realtime:start`, uses `/ready`, one replica and a ten-second drain. It has no migration command. Its presence does not verify deployed dashboard settings. [Web readiness](../src/lib/health.ts) currently establishes database connectivity through `SELECT 1`; it is **not** a complete feature-schema/grant/enforcement probe. [Realtime readiness](../realtime/src/database.ts) checks required chat notification/privacy/moderation/posting triggers and decision-column grants once `chat_room` exists. Neither process health nor a successful web connectivity probe replaces step 4.

| Version combination | Supported interpretation |
| --- | --- |
| Latest realtime with chat schema only through 032 | Chat-aware `/ready` fails: migrate/grant 033 before serving with this binary |
| Current web message writer with schema only through 032 | Unsupported even with posting controls disabled: canonical writes read 033 mute status. Web connectivity health alone can still succeed; migrate/grant 033 before routing traffic to this binary |
| Old listener with 029/033-producing writes | Unsafe: exact withdrawal/posting events may be ignored; keep consumers drained until compatible |
| Pre-031 web reader after messages have been removed | Unsafe even when the moderation write flag is off |
| Older message writer after 033, with required decision grants | Database INSERT guard blocks muted content, but an old UI/typing consumer is not full feature compatibility |
| Current compatible web/realtime with controls disabled | Existing restrictions/removal/mute enforcement must remain active; disabling writes is not a data reset |
| Binary rollback retaining compatible decisions/readers and additive schema | Eligible only after the actual candidate is locally qualified; no blanket permission to run pre-031/pre-033 binaries |

For rollback, disable new moderation/posting actions first, keep compatible readers/decision enforcement, and retain all additive schema/data. Never drop 031 removal state or 033 guards to make an old version work; never clear restrictions, mutes, read cursors or historical evidence as part of a binary rollback. An incompatible candidate requires maintenance and a separately reviewed compatibility plan. No zero-downtime or multi-replica production capacity claim is established by local qualification.

## Defensive review and permanent coverage checklist

The combined PR review is against its actual stacked base, `feature/ts-chat-014-message-moderation`, rather than treating earlier outstanding branches as merged main. The baseline A/B/C implementation adds 032/033 and reuses existing authorities, infrastructure and immutable-message protections. Current D corrections and exact execution evidence must be reviewed independently in the handover.

The defensive review consulted the eleven handover/architecture documents named by D: [015A](ts-chat-015a-handover.md), [015B](ts-chat-015b-handover.md), [015C](ts-chat-015c-handover.md), [chat rooms](chat-rooms.md), [administration](chat-room-administration.md), [moderation](chat-room-moderation.md), [notifications](chat-room-notifications.md), [011C](ts-chat-011c-handover.md), [012A](ts-chat-012a-handover.md), [013](ts-chat-013-handover.md) and [014](ts-chat-014-handover.md), plus the repository [agent instructions](../AGENTS.md). Their relevant security, lifecycle, deployment and regression sections were checked against the current implementation; historical command results are not new D evidence.

| Requirement cluster | Permanent verification sources |
| --- | --- |
| Current actors, canonical hierarchy, student/parent and safeguarding/session denials | [Permission units](../tests/chat-permissions.test.ts), [A management PostgreSQL](../tests/integration/chat-member-management.test.ts), [canonical authority](../tests/integration/chat-authority.test.ts) |
| Submitted search, approved names, bilateral hiding, exact filtered counts and bounded cursors | [A data/API tests](../tests/chat-member-management-data.test.ts), [A PostgreSQL](../tests/integration/chat-member-management.test.ts), [native member journeys](../tests/browser/chat-member-management-browser.test.ts) |
| Membership sanctions, independent severity/layers, final eligibility/capacity and new history boundary | [B action PostgreSQL](../tests/integration/chat-member-management-actions.test.ts), [authority/foundations](../tests/integration/chat-foundations.test.ts), [combined D journeys](../tests/integration/chat-member-management-qualification.test.ts) |
| Identity-bound mutes, durations, layers, expiry/restart and active restriction precedence | [C domain units](../tests/chat-posting-mutes.test.ts), [C PostgreSQL](../tests/integration/chat-posting-mutes.test.ts), combined D journeys |
| Origin/CSRF, current session scope, forged selectors, protected field projection and safe errors | [A API](../tests/chat-member-management-api.test.ts), [B API](../tests/chat-member-management-actions-api.test.ts), [C API](../tests/chat-posting-mutes-api.test.ts), [participant message API](../tests/chat-messages-api.test.ts) |
| Stale admission/versions, duplicate uncertain requests, concurrent sanctions/clears/extensions/revocation and failed evidence atomicity | B/C PostgreSQL and combined D transaction-barrier journeys |
| Direct INSERT and actual send ordering, immutable messages and safe removed-message replay | C PostgreSQL, [message integration](../tests/integration/chat-messages.test.ts), [migration/grant integrity](../tests/integration/chat-migration.test.ts), [moderation visibility](../tests/integration/chat-moderation-visibility.test.ts) |
| Exact membership/posting withdrawal, multiple sessions, stale lookups, retained occupancy/read and resource release | [Posting realtime tests](../tests/realtime-room-posting-mutes.test.ts), [exact membership invalidation](../tests/realtime-room-membership-invalidation.test.ts), [actual room Socket.IO](../tests/integration/realtime-room-messaging.test.ts), occupancy/typing PostgreSQL suites |
| Final shared-port retirement, zero newly queued disconnect data, independent peers and idempotent cleanup | [Actual SDK/server wire regression](../tests/realtime-client-retirement-wire.test.ts), shared realtime client tests and the final notification browser offline scenario; distinguish local disposal from observed server transport closure |
| R11–R20 typing navigation/privacy/renewal/expiry/progress and private independence | Existing permanent chat/realtime typing, mixed-progress, continuous-privacy and private messaging suites; existing targeted native typing benchmark |
| R21 meaningful read evidence, R22 churn reconciliation, R23 current unread divider | [Visibility](../tests/chat-unread-visibility.test.ts), [reconciliation](../tests/chat-unread-reconciliation.test.ts), [divider](../tests/chat-unread-divider.test.ts), [native PostgreSQL reconciliation](../tests/integration/chat-unread-reconciliation.test.ts) |
| Notification choices, current eligibility, flood protection, deduplication and removed-target withdrawal | [Preference PostgreSQL](../tests/integration/chat-notification-preferences.test.ts), existing notification/controller/native benchmark and TS-CHAT-014 removal regression families |
| Least-privilege web/manager/realtime reads and denied protected evidence | Migration tests, C dedicated-manager test, [occupancy](../tests/integration/realtime-room-occupancy.test.ts) and [typing](../tests/integration/realtime-room-typing.test.ts) restricted principals |
| Account switching, held responses, desktop/mobile focus, draft/viewport preservation and obsolete timer cleanup | [A/B client](../tests/chat-member-management-client.test.ts), [C client](../tests/chat-posting-mutes-client.test.ts), member/participant React and complete member browser suite |
| Active ban/mute persistence, actual listener loss/reconnect, fresh authority, superseded expiry and native service restart | [Realtime reliability PostgreSQL/Socket.IO qualification](../tests/integration/chat-member-management-reliability.test.ts): two successive real service instances and eight authenticated Node Socket.IO clients in one Node process; neither eight browsers nor two operating-system realtime processes |
| Web process replacement with retained authoritative state | [Member browser scenario S](../tests/browser/chat-member-management-browser.test.ts) replaces the actual Next.js child process; the existing Windows fixture uses child-process termination for replacement/teardown, so it does not prove graceful web shutdown |
| Representative member-management latency and sustained cross-room progress | [Native latency benchmark](../benchmarks/chat-room-member-management.ts) uses five warmups and 100 measured operations per scenario/population, with mutation preparation/reset outside timing; [sustained qualification](../benchmarks/chat-room-member-management-sustained.ts) distinguishes authenticated Socket.IO clients at 100 accounts from simulated network adapters at 500/1,000 accounts, using actual PostgreSQL authority and native timers |

Static account-switch review checks keyed controller ownership, asynchronous generation fences, synchronous protected-DOM concealment, one per-document reload guard, listener unsubscription, BroadcastChannel closure and controller disposal. These mechanisms do not establish the cause of a renderer crash. C's Edge 159 failure and Chrome success remain distinct historical observations; D must report its current focused reproduction, metrics and three complete qualified runs without counting a crash as a pass or weakening account-switch assertions.

Run the supported required commands and the new `npm run chat:benchmark:member-management` through the existing guarded disposable infrastructure. Resource-intensive browser/database/benchmark executions are sequential; benchmark qualification does not overlap compilation. The root validation ledger records source fingerprints, timings, exit codes and rerun reasons. Tests/counts may contain parents and repeated coverage; report unique final-family totals without double counting.

The moderation browser entry explicitly enables `CHAT_ROOM_MODERATION_ENABLED` for its own test process and inherited owned web child, then restores the prior parent value during teardown. It leaves the shared runner and other fixtures unchanged. A disabled feature returns `503 UNAVAILABLE`; that response cannot substitute for the ordinary-account `403`/`404` authority-denial assertions. D retains the original failed configuration epoch and its bounded response diagnostic separately from final enabled-feature qualification.

## Operational limits

Qualified local fictional-account tests do not establish production capacity, human attention, human screen-reader quality, all-browser compatibility, distributed notification atomicity or multi-replica correctness. Protected evidence retention/purge policy and operational safeguarding processes require separate decisions; this feature does not erase previously viewed copies. No new reporting, external notification channel, ownership transfer, role-promotion workflow, supervised participation or account-wide sanction is included. TS-CHAT-016/017 functionality and TS-CHAT-018 platform-wide stress qualification remain outside this implementation.
