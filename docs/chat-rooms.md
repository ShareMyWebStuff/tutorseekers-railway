# Chat room database and server foundation

TS-CHAT-001 adds an internal PostgreSQL/TypeScript domain for persistent rooms. It provides no chat page, navigation, HTTP endpoint, server action, live room subscription or group notification. [The handover](ts-chat-001-handover.md) records verification and acceptance evidence. Private direct/supervised messaging remains a separate domain with its original rules and tables.

## Architecture and identity

`getChatRoomService(headers)` is the server-only entry point. It uses the existing Better Auth session resolver, opaque messaging actor and singleton authentication pool. The repository rechecks the current session, account, profile, owner and membership within each transaction; caller-provided roles, owner IDs, verification and safeguarding flags are rejected. Pure types/policies stay independently testable, as in private messaging.

```mermaid
flowchart LR
    A[Existing Better Auth] --> S[Server-only chat service]
    S --> R[Chat room repository and policies]
    R --> P[Existing PostgreSQL pool]
    P --> C[Chat room tables]
    P --> I[Protected messaging identities]
    P --> E[Current accounts, profiles and blocks]
    M[Private messaging domain] --> P
```

```mermaid
erDiagram
    user ||--o| messaging_identity : "nullable protected link"
    user ||--o| messaging_profile : eligibility
    messaging_identity ||--o{ chat_room : "creator or tutor owner"
    chat_room ||--o{ chat_room_member : memberships
    messaging_identity ||--o{ chat_room_member : participates
    chat_room_member ||--o{ chat_room_message : "composite sender membership"
    chat_room ||--o{ chat_room_message : "one persisted copy"
    chat_room ||--o{ chat_room_audit_event : history
    messaging_identity ||--o{ chat_room_audit_event : "actor or target"
```

Migration `017_chat_room_foundations.sql` adds four tables. It does not change earlier migrations, registration defaults, existing accounts/profiles, private conversations, preferences or notification jobs. Chat reuses `messaging_identity`; it does not duplicate authentication or personal profiles.

## Ownership and account lifecycle

`chat_room.ownershipType` is `platform` or `tutor`. Platform rooms have no owner identity and remain valid after the original administrator's account deletion. Tutor rooms have one immutable `ownerIdentityId`. `createdByIdentityId` is a separate protected attribution. Neither membership role nor client input transfers ownership.

The tutor owner has an active ordinary membership and consumes one capacity slot. There is no competing `owner` membership role. Creation and that membership commit atomically; a deferred constraint rejects an orphan tutor room. Owner membership cannot be removed, deleted or left in this foundation, including after archiving. An explicit transfer/closure workflow belongs to TS-CHAT-016.

Current owner eligibility is checked on every ordinary operation. A deleted account, active ban, role change, unknown/under-18 age, revoked tutor verification or restricted messaging makes the room unavailable immediately through authoritative queries. No scheduled fan-out update of every owned room is needed. Stored room status is preserved; effective availability also depends on the current owner. Administrators can inspect configuration, suspend/archive and prepare recovery metadata without acquiring message-body access or silently transferring ownership.

Account deletion unlinks the existing protected identity through its established `ON DELETE SET NULL` lifecycle. Chat owner/creator/sender/audit references remain attached to that protected UUID; history is retained. `removeDeletedMember` lets an authorised manager remove a detached ordinary membership with current generation/version checks, freeing its capacity slot without deleting authorship. It cannot remove the tutor owner or reactivate/promote a deleted account.

## Visibility, audiences and safeguarding

| Visibility | Discovery | Admission | Message history |
| --- | --- | --- | --- |
| `public` | Eligible authenticated accounts | Explicit eligible self-join | Current active membership required |
| `approval_required` | Eligible authenticated accounts | Manager-authorised admission; request/approval delivery workflow deferred | Pending requests confer no access |
| `private` | Concealed from ordinary discovery | Manager-authorised admission; invitation delivery/token workflow deferred | Non-members receive the same unavailable result as a missing room |

Visibility never establishes age, eligibility or membership. Audiences are `adults`, `verified_tutors`, `adult_students`, `adult_guardians` and reserved `supervised`. For ordinary participation all accounts must be eligible adults with enabled messaging; tutors additionally require current verification. Eligible tutor owners retain their teaching/moderation participation in their own student/guardian audience room and still consume a slot. There is no owner exception for `supervised`.

**Supervised group participation is denied in this ticket.** Under-18 and unknown-age users cannot discover, join, read or send in these groups. Existing guardian links confer no room membership or private information. TS-CHAT-017 must define group supervision, consent, safe audiences, oversight and revocation before children gain group access. Private visibility cannot bypass these gates. Room membership grants no new private-message initiation rights.

## Authority and permission matrix

| Current actor/context | Creation | Configuration/moderation | Ordinary messages |
| --- | --- | --- | --- |
| Anonymous, missing profile, unknown age, under-18, restricted or banned account | Denied | Denied unless independently active administrator metadata authority | Denied |
| Eligible adult student/parent | No room creation | No management of others | Audience-appropriate current membership only |
| Tutor role without adult/verified/enabled profile | Denied | Cannot use tutor ownership | Denied |
| Eligible verified adult tutor | Tutor-owned rooms | Own eligible rooms | Current audience/membership/posting policy |
| Tutor owner | Immutable ownership; one slot | Own configuration, admission, moderation, lock/archive | Active eligible member; current room status/posting policy |
| Active room moderator | No platform authority | Room-scoped member moderation/admission only | Current audience/membership/posting policy |
| Former `left` member | No stale authority | No cached moderation | No content; may rediscover and explicitly rejoin a public room with the current generation |
| Restricted/removed/banned member | No stale authority | No cached moderation | No reads, sends, self-rejoin or ordinary metadata discovery |
| Active platform administrator | Platform rooms | Metadata management, suspension/recovery and audit | No automatic body access; ordinary admin participation is denied in 001 |

Moderators cannot transfer ownership, create platform rooms, edit another room, grant administrators, promote moderators, change an owner/other moderator or override suspension. The initial administrator content-inspection path is deliberately absent; a future explicit, audited safeguarding pathway is required. Internal denial reasons remain separate from generic public-safe errors.

## Room and membership lifecycle

| Room state | Ordinary discovery/admission | Read | Send |
| --- | --- | --- | --- |
| `draft` | Management only; compulsory owner membership only | Denied | Denied |
| `active` | Subject to visibility/audience/current eligibility | Active members | Subject to posting mode |
| `locked` | Discoverable when `public` or `approval_required`; new joins denied | Existing eligible active members | Denied |
| `archived` | No ordinary discovery or joins | Existing eligible active members | Denied |
| `suspended` | Administrative metadata only | Denied | Denied |

Allowed transitions are draft → active/archived/suspended; active → locked/archived/suspended; locked → active/archived/suspended; archived → active/suspended; suspended → draft/active/locked/archived. Suspension and leaving suspension require administrators. Reactivation also checks expiry/current tutor-owner eligibility. Repeating the same status is an idempotent no-op. Expiry denies ordinary admission/content; it does not erase history.

Membership roles are `member` and `moderator`; statuses are `active`, `left`, `removed`, `restricted`, `banned`. One `(roomId,identityId)` row survives the entire lifecycle. Access/role transitions increment its generation and optimistic version. Self-rejoin is limited to `left` with the expected generation; removed/restricted/banned restoration requires explicit authorised management and current target eligibility. Existing memberships cannot be silently recreated by `addMember`.

Rejoining resets the role to `member`, creates a new history boundary at the room's next message sequence and resets the read cursor to boundary minus one. Prior moderator privileges do not silently return. An authorised later promotion is a separate audited change. A removed/banned user's cached object cannot authorize subsequent reads or sends.

## Messages, history and private read state

One `chat_room_message` row stores each original room message. The composite foreign key retains sender membership integrity. A database trigger serializes allocation on the relevant room row; callers cannot supply the sequence and no `MAX()+1` or timestamp ordering is used. Canonical numeric bigint ordering is qualified in history SQL to avoid a text-cast output alias sorting `10` before `2`.

Message identity, sender, membership generation, body, sequence and creation time are immutable. Sender-scoped client UUID uniqueness is global across rooms. Canonical retries return the same currently authorised message only when room, body and membership generation match. Changed requests or a replay across an old membership boundary conflict without disclosing old bodies. An aborted insert rolls back its sequence allocation.

Messages use existing meaningful plain-text/10,000-code-point validation. Config text is trimmed and bounded; syntactic HTML tags are rejected without rejecting mathematical comparisons. No HTML is trusted or rendered by this ticket. The future UI must use escaped text.

Read state is integrated into `chat_room_member`, giving one current cursor per membership rather than one receipt/notification row per recipient per message. Cursors advance monotonically, cannot target a missing/future visible message and cannot cross the membership history boundary. Concurrent stale read updates retain the furthest current position. Management/member-list projections exclude another member's read cursor and history boundary.

Unread work is deferred to TS-CHAT-012. A future count must consider the current history boundary, sender-owned messages and any future moderation visibility; simple sequence subtraction is not a correct general unread calculation. No unread badge, group delivery/read receipts or per-member notification fan-out is introduced.

## Blocking and transaction safety

The conservative initial rule denies ordinary room participation when the actor or tutor owner has a private-message block involving any retained membership in that room. Historical memberships are included because their messages remain. This is intentionally stricter than hiding selected messages, and does not rewrite private blocks or room memberships. A user blocking another user outside this room does not automatically affect an unrelated room. Group-specific moderation and block presentation require later safeguarding/product review.

The check probes only actor/owner block edges through existing forward/reverse indexes and matches them to room membership keys. It does not load every room member or compare every pair on each message. The existing canonical private block operation takes exclusive protected-identity locks; chat takes compatible reader locks between chat callers that conflict with that writer. Real PostgreSQL race tests verify both block-first and send-first ordering. Arbitrary privileged SQL that inserts block rows without that canonical lock protocol is an operator-maintenance boundary, not a supported authenticated mutation path. Such maintenance must use the canonical operation or quiesce affected activity. No new trigger changes private block behaviour, and no row-level-security claim is made.

Transactions use the existing opaque session identity and bounded local statement/lock/idle timeouts. The common order is sorted current account rows, sorted existing profile rows, sorted protected identities, actor session, room and membership. Missing profile rows fail closed rather than gaining authority from an unlocked later insertion. Room ownership cannot change between the initial link lookup and the locked room read. Reads use shared room locks; joins, member changes, sends, cursor writes and configuration mutations serialize on the relevant room row. No provider/network request runs inside these transactions.

Capacity is counted under that room lock. Defaults and TypeScript limits live in `chatRoomLimits`: tutor default 30/maximum 100, platform default 500/maximum 10,000. The SQL bounds deliberately mirror these hard ceilings. Change both policy and additive database constraints in a future reviewed migration when changing production policy. The owner occupies one slot. The database independently guards competing inserts; an unlocked count followed by a separate insert is never used.

Expected room versions guard configuration/status changes. Membership generations and versions guard removal, restoration and stale content actions. Authorization occurs **before** checking another member's expected version, so an unauthorised private-room lookup cannot infer current membership state from a conflict result. Canonical errors conceal missing and inaccessible rooms consistently. Deadlock/serialization retries are bounded; expired/revoked sessions are rechecked before commit.

## Audit and database privileges

Administrative changes append `room_created`, `room_updated`, `room_status_changed`, `member_added`, `member_status_changed` or `member_role_changed` in the same transaction. Audit actors/targets are protected UUIDs, with a database timestamp and enum-only allowlisted status/role metadata. No body, address, token, full account record or arbitrary request JSON is stored. Room creation also records its owner's compulsory membership. Audit rows and original messages reject ordinary updates/deletes; membership history cannot be hard-deleted. Retention/deletion of this history requires a separately approved maintenance policy rather than automatic chat cleanup.

All new tables/functions revoke PUBLIC privileges. Functions are invokers with a controlled `pg_catalog` search path and trusted-schema qualification; no SECURITY DEFINER is introduced. The migration does not create/grant a realtime, email or push role. Browsers receive no database access. Existing private-message grants are not broadened.

The chat-domain statement set needs current account/profile/identity/session/block metadata, identity creation, room/member writes, message/audit INSERT and permitted SELECT. Chat statements do not need account email, session token, authentication password or private-message body SELECT. This narrow grant model is **not the complete grant set for the shared Better Auth web process**: that principal still needs its existing authentication/private-messaging permissions in addition to the reviewed chat grants. Do not replace working authentication grants with chat-only grants. Message/audit UPDATE/DELETE/TRUNCATE are not normal chat writer operations. PostgreSQL row-level `FOR SHARE` locks additionally require UPDATE privilege on at least one safe column of each locked relation; a SELECT-only grant is insufficient. The positive least-privilege integration test records the exact working chat-only column grants and verifies denied sensitive reads/history rewrites. Actual production role assignment remains an operator action.

These are application authorization boundaries over a trusted database principal, not PostgreSQL per-user RLS. A database owner/superuser remains privileged maintenance authority. New realtime subscriptions and notification lanes must receive their own future review rather than inheriting broad chat grants now.

## Indexes and performance evidence

Indexes cover active/locked discoverable rooms by audience/ID, tutor-owned rooms by owner/ID, account membership lookup, current room membership/counts/pagination, numeric recent/history message keysets, sender/client idempotency and chronological audit keysets. Membership itself stores the one private read cursor. There is no offset pagination, full-history load, per-room connection or per-member message copy. Read cursor writes and sends currently serialize on the room row; this is an explicit foundation trade-off to measure in TS-CHAT-018.

The [TS-RT-014 results](realtime/performance-results.md) showed that private-messaging target capacity was not met and that hot-recipient exclusive locks produced large queues. Chat therefore avoids a permanent exclusive owner-identity lock on every room action and does not reuse the private per-recipient journal/outbox for each group message. This is a design decision, not a claim that group realtime capacity has been demonstrated.

`npm run chat:benchmark` creates only synthetic records in a nonce-owned disposable chat test schema, retains database constraints/triggers, and records bounded `EXPLAIN (ANALYZE, BUFFERS)` observations and storage. Raw parameter conditions, bodies, credentials and addresses are not public plan fields. Its report records actual counts, queried populations and cleanup. Schema/query benchmarks do not establish HTTP, Socket.IO, video or production capacity. The [handover](ts-chat-001-handover.md) contains the actual executed dataset and findings; configured 100,000-account capability alone is not evidence of supporting that registered population.

## Local fixtures and verification

Use Node.js 24, existing locked dependencies and local PostgreSQL/PostGIS. Normal developer databases and accounts must not be reset or adopted by these commands. No additional production database/service or new dependency is required.

For unit/type checks:

```sh
npm run chat:typecheck
npm run chat:test
```

For PostgreSQL tests, privately set `CHAT_TEST_DATABASE_URL` to an explicit loopback URL with the exact database name `tutorseekers_chat_test`; production/Railway, connection-property overrides and ordinary `DATABASE_URL` fallback are rejected. Each fixture creates a random nonce-owned schema, applies migrations and cleans its pools/schema/temporary roles. Database test files run serially because the earlier 512 MiB environment exhausted memory with parallel files.

```sh
npm run chat:test:db
npm run chat:benchmark
```

For persistent fictional development fixtures, first create an operator-owned **separate local development database** named `tutorseekers_chat_development`, with PostGIS available. Set `DATABASE_URL` explicitly to that disposable development database for the existing migration command; do not repoint or reset a normal database. Privately provide `CHAT_SEED_DATABASE_URL` for that same database and `CHAT_SEED_PASSWORD` (12–128 characters).

```sh
npm run db:migrate
npm run chat:seed:local
```

The seeder refuses production/Railway/non-loopback/foreign database names and unknown accounts. Its local-only ownership/nonce manifest and advisory lease prevent adoption and concurrent initialization. Official Better Auth registration uses fictional `ts-chat-001.*@example.test` accounts; successful reruns check the same private password without changing credentials or reviving completed fixture state. This is never automatic production tutor verification. Five synthetic accounts support fourteen rooms: General Chat, Mathematics, Science, English, Exam Preparation, Tutors' Lounge (verified tutors only), tutor public/approval/private rooms and locked/archived/suspended/revoked-owner/full rooms. No room is inserted by migration 017. These fixtures are database-only; they do not add a chat UI.

## Migration, rollback and next tickets

Apply `npm run db:migrate` through the current migration principal. It serializes additive migrations in one transaction. Migration 017 creates only chat tables/functions/indexes and leaves prior data and migrations intact. Assign reviewed web-writer grants separately before any future chat endpoint is enabled; existing realtime/notification principals receive nothing automatically.

Binary rollback leaves the additive schema/history in place. No down migration or automatic drop of populated chat tables is provided. Database restoration, destructive retention and ownership transfers require an explicit operational procedure. Existing private messaging remains independently deployable because this foundation adds no public route or startup dependency on room subscriptions.

TS-CHAT-002/003 can build management over the internal service; discovery/join/invitation UX belongs to 004–007; complete public group send/history and Socket.IO belong to 008/009. Occupancy, typing, unread/recovery, moderation content tooling, reactions and notifications remain future work. Ownership recovery/quotas, supervised safeguarding, production load/resilience and video integration require their later tickets. Do not present these extension points as shipped end-user features.
