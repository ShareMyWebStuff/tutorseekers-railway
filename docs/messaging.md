# Messaging database foundations

TS-MSG-001 supplies persistent records and authorization; TS-MSG-003 completes the authenticated HTTP API/workspace and TS-MSG-004 corrects archives and Unread filtering. TS-RT-006 adds live global unread totals. TS-RT-007 adds authorized incoming conversation history, previews, ordering and personal read/archive synchronization through the existing realtime architecture. Messaging, initial counts and local read refresh remain usable without realtime. TS-RT-013 adds independently optional [email notifications for unread messages](#optional-email-notifications).

Migration `006_messaging_foundations.sql` adds seven tables and integrity triggers without changing earlier migrations or existing authentication data. Migration 007 adds bounded HTTP rate-limit state, 008 separates the unread-refresh allowance, 009 publishes focused messaging access invalidations, and 010 adds direct-block/closure reply-capability notifications. Migration 011 adds content-free participant read-access generations and a bounded draft-access action. TS-RT-007A separates selected refresh ownership from inbox filters and corrects bidirectional pagination; TS-RT-007B independently revalidates retained drafts after permission changes. Existing members receive no eligibility profile or automatic verification. `/messages` provides the workspace and the navbar displays authoritative unread messages.

Migration 012 adds bounded durable invalidation recovery, 013 adds explicit presence consent, and 014 adds exact delivery coverage and independent read-sharing consent. TS-RT-011 exposes public receipts only for currently communicating eligible adult direct pairs; private read/unread behavior remains available under its existing policy. No historical private cursor is backfilled into public receipt state.

Migration 015 adds optional browser notification consent, encrypted session-owned subscriptions and a separate durable push mailbox. It does not backfill historical messages or change receipt, unread or recovery semantics. See [optional browser notifications](#optional-browser-notifications).

Migration `016_unread_message_email_notifications.sql` adds default-off email consent, an independent email consent generation, durable source intents/recipient batches, acceptance history and fingerprint-based suppression. Existing unread messages are not backfilled. The current web application requires all pending migrations through 016 even when delivery flags are off; the Socket.IO foundation and optional channel processor grants remain separate.

## Data model

```mermaid
erDiagram
    user ||--o| messaging_profile : "current eligibility"
    user o|--o| messaging_identity : "nullable account link"
    messaging_identity ||--o{ guardian_student : "guardian"
    messaging_identity ||--o{ guardian_student : "student"
    messaging_identity ||--o{ conversation : "created by"
    conversation ||--|{ conversation_participant : "membership"
    messaging_identity ||--o{ conversation_participant : "participant"
    conversation ||--|{ message : "ordered history"
    conversation_participant ||--o{ message : "composite sender membership"
    messaging_identity ||--o{ user_block : "blocker"
    messaging_identity ||--o{ user_block : "blocked member"
```

| Table | Responsibility |
| --- | --- |
| `messaging_identity` | Protected UUID identity with a unique nullable `userId` reference to the existing Better Auth text ID. Account deletion removes this link while preserving message authorship and conversation relationships. It stores no name, email, role or authentication credential. |
| `messaging_profile` | Current server-controlled age category, tutor verification and messaging status, keyed by Better Auth `user.id`. Defaults are `unknown`, `unverified` and `pending`; a missing profile is ineligible. |
| `guardian_student` | Explicit guardian/student identity relationship with pending/verified/revoked/rejected status and verification/revocation timestamps. Self-links and duplicate pending/verified pairs are rejected. Terminal history is preserved; a later verified relationship is a new row. |
| `conversation` | UUID, trimmed plain-text subject, direct/supervised type, creator identity, active/closed/restricted status, database timestamps and bigint next-message allocator. Subjects are required, non-whitespace and at most 150 Unicode characters. Multiple conversations between the same members are permitted. |
| `conversation_participant` | Composite conversation/identity membership, participant type, active/removed/restricted status, independent read cursor, personal archive timestamp and leaving timestamp. Identity/type/joining information cannot be rewritten. |
| `message` | Immutable UUID message with a composite foreign key to its sender's conversation membership, positive bigint sequence, database timestamp, plain-text body and optional sender-scoped client UUID. Bodies must contain meaningful content and be at most 10,000 Unicode characters. |
| `user_block` | Unique directional block between two protected identities. Self-blocking is rejected; duplicate insertion is harmless. A block is not a deletion of conversation evidence. |
| `conversation_receipt` | Migration 014's optional compact delivery/read evidence for one receiving membership: exact positive int8 multiranges and policy/read-consent generations. No body, per-message timestamp or raw peer private cursor. Each range set has at most 256 fragments. |

The protected identity is the extra table needed to preserve valid foreign keys and authorship when Better Auth deletes an account. Direct user foreign keys on every message would either prevent deletion or destroy history. Current authorization always resolves the nullable identity link back to the live user and current messaging profile; the protected UUID is never proof of eligibility.

Subject normalization removes surrounding Unicode whitespace and preserves meaningful internal spacing. Message bodies preserve line breaks, Unicode, emoji and intentional surrounding whitespace. The interface renders subjects and bodies as escaped plain text, including equations such as `3 < 5`, and never uses `dangerouslySetInnerHTML`. No end-to-end encryption is implemented or claimed.

## Trusted actor and server boundaries

Future application routes should call `getMessagingService(headers)` from `src/lib/messaging/service.ts`. That module has a `server-only` boundary, uses the existing Better Auth session lookup with cookie-cache bypass, and reuses the existing cached authentication PostgreSQL pool. It does not create a pool for each operation.

The resolved actor is an opaque, non-serializable handle. A user ID, role, participant type or verification flag received from a browser cannot construct that authority. Every repository transaction rechecks the current database session, expiry and active account ban, including after operations that may have waited for locks. Injected session resolution in tests is server-side dependency injection, not an environment bypass or public authentication API.

`permissions.ts` centralizes the product policy in typed decisions. Database loaders retrieve current accounts, messaging profiles, participant memberships, relationships and blocks before applying it. List and unread SQL use the same policy as a set-based predicate, so inaccessible conversations are filtered before their metadata or counts are returned. Integration tests compare individual access, listing and unread behavior after restrictions change.

`MessagingError` exposes a generic message with a typed internal code and optional decision reason. Future public routes must keep sensitive internal reasons private, including who blocked whom, a ban status or a guardian relationship. Detailed PostgreSQL exceptions, subjects, bodies, tokens and relationship data are not logged or returned by these operations. No message-browsing administrative bypass exists, and no browser receives database credentials. PostgreSQL row-level security is not claimed: the application boundary and current-state checks authorize members; trusted database maintenance remains privileged.

## Initial permission matrix

These are conservative initial product assumptions, not a statement that account roles establish age, verification or legal/safeguarding compliance. A confirmed business policy can later change the centralized rules.

| Initiator / context | Initial policy |
| --- | --- |
| Adult student → tutor | Permit only when both messaging profiles are enabled, the student is confirmed adult, the tutor is confirmed adult and verified, neither account is actively banned, and neither has blocked the other. |
| Adult parent/guardian → tutor | Permit an enquiry on the parent's own behalf under the same eligibility/block restrictions; no student information or guardian relationship is implied. |
| Tutor → adult student or guardian | Permit replies only within a currently authorized conversation; unsolicited tutor initiation is denied. |
| Under-18 student → tutor | Require an enabled under-18 student, eligible verified adult tutor and eligible adult supervising guardian with a current verified relationship, included from creation. |
| Guardian → supervised student/tutor conversation | Require that guardian's verified link to the intended under-18 student, plus the same complete eligible arrangement. |
| Tutor → under-18 student | Permit replies only in the existing authorized supervised arrangement. |
| Student ↔ student, tutor ↔ tutor, guardian ↔ guardian | Denied. |
| Administrator | No automatic private-message access. Future moderation requires its own explicit, auditable access workflow. |
| Unknown age, missing profile, disabled messaging or unverified tutor | Deny the affected arrangement. A role, Google login, email or name does not supply the missing eligibility. |

The application checks every required participant, rather than allowing one eligible actor to override another member's restrictions. Expired bans use the existing Better Auth semantics and are inactive; permanent or unexpired bans deny access. Changed account roles are evaluated from current PostgreSQL values, never a historical client claim.

Examples:

- An enabled adult student can create a conversation with a verified adult tutor and send its first message atomically. The tutor may then reply; their own outgoing messages do not count as unread for them.
- An enabled adult parent can enquire privately with a verified tutor without disclosing information about an unverified student.
- An enabled under-18 student and linked guardian can create one supervised conversation with a verified tutor. All three are participants from the first persisted message.
- An unrelated guardian cannot read that conversation even when they know its UUID. A relationship by itself does not grant access to other conversations.

## Guardian supervision and changes

The initial repository permits exactly three participants in a supervised conversation: one under-18 student, one eligible verified tutor and one active authorized guardian. The relational schema can represent additional supervising guardians for a future approved policy; it does not expose unrestricted group creation or current access to arbitrary additional participants.

Deferred database constraints require a complete conversation arrangement, creator membership and initial message in the same transaction. A message cannot first be stored in a private tutor/child conversation and have supervision added afterward. New messages also require the structural arrangement to remain active. The permission service additionally requires current age, account eligibility and a verified guardian link.

Revoking a guardian relationship, removing/restricting a required participant, deleting a required account, or an applicable block makes a supervised conversation inaccessible for reading, sending, read updates, archiving and unread aggregation. History remains stored for a future authorized safeguarding workflow; the repository does not silently select another unrelated guardian or downgrade the conversation.

When a student becomes an adult, an existing supervised conversation remains supervised and fails its original under-18 arrangement checks. An explicit future transition workflow must decide continued access and guardian involvement. It is not automatically converted into a private conversation.

## Blocking, closed conversations and archives

A block in either direction prevents new direct conversations and further sending in existing direct conversations, irrespective of who initiated the conversation. Otherwise-authorized participants retain direct historical read/read-cursor/archive access. Removing the block explicitly restores sending only if all other permissions still pass.

For supervised conversations, a block between any required participants denies the entire arrangement's current access; it never removes the guardian or destroys messages. Removing a restriction does not send a message or create a new conversation automatically.

Closed conversations retain otherwise-authorized historical read access but reject sending. Restricted conversations deny access and contribute no unread information. Archiving is personal, excludes that participant's conversation from the default list, and does not mark messages as read or reset unread counts. `includeArchived: true` explicitly includes archived conversations in listings. Explicit unarchiving changes only the requesting participant's archive state. A genuinely new message restores the conversation for eligible active participants, including an archived sender and an authorized supervising guardian, within the message transaction. Existing read positions remain unchanged. Failed message transactions leave archives unchanged. An idempotent retry preserves an archive chosen after the original message, and reading an archived conversation does not restore it.

## Ordering, idempotency and read positions

The allocator lives on `conversation.nextMessageSequence`, starting at 1. A checked-out transaction client atomically advances it with `UPDATE ... RETURNING`; no application code computes an unprotected `MAX(sequence)+1`. Unique `(conversationId, sequence)` plus an insertion trigger enforce monotonic allocated values. Database-generated message timestamps update `lastMessageAt` and `updatedAt` in the same transaction. A rollback restores the allocator and metadata along with the message.

Sequences, read cursors and aggregate counts are decimal **strings** in repository DTOs. PostgreSQL bigint values must not pass through JavaScript `Number`; tests cover values beyond `Number.MAX_SAFE_INTEGER`. Ordering inside a conversation uses sequence, including when timestamps are equal. Message history is paginated newest first with `beforeSequence`; conversation lists use an exact UTC microsecond timestamp plus UUID tie-breaker. Converting the latter cursor through a millisecond JavaScript `Date` would lose ordering precision.

The optional client UUID is unique for the authenticated sender's protected identity across conversations. Exact retries return the original logical result after current authorization is rechecked. Reusing the key for another body or conversation returns a generic conflict and does not disclose the other conversation. Initial conversation retries must also match subject, participant arrangement and initial message. Concurrent retries serialize on participant identity locks and do not leave orphan conversations. When a client UUID is omitted, the caller has not requested an idempotency guarantee.

Each participant has one durable `lastReadSequence`. Explicit updates use a monotonic database update and can only target an existing permitted message sequence in that conversation. One member cannot supply another member as the read-cursor owner. Two devices sharing an account share that participant cursor: if one advances to 12 and a stale device later submits 8, the cursor remains 12. Reading does not move anyone else's cursor, and sending does not implicitly read earlier incoming messages.

Unread messages are counted in SQL when their sequence is greater than the current participant's read cursor and the sender is another participant, after current access checks. The repository provides per-conversation unread messages, total unread messages and a separate count of conversations with unread messages. For example, three unread messages in one conversation and two in another produce five unread messages and two unread conversations. A supervising guardian has an independent cursor. No denormalized unread counter or per-message receipt table is added; the live navbar badge uses unread **messages**.

## Transactions and concurrency

Every repository operation uses the same checked-out client for its transaction and releases it in `finally`. The operation is bounded by statement, lock and idle-transaction timeouts. Failed writes roll back; deadlocks/serialization failures receive at most two retries. No transaction waits for an external service.

Permission-sensitive operations use deterministic account and identity locking, then the conversation, current participant rows, profiles, guardian relationships and block rows. Native user/profile/relationship updates conflict with the matching shared row locks. Identity `FOR UPDATE` locks also conflict with the foreign-key key-share locks taken by a newly inserted block or guardian relationship, protecting an absence check from a concurrent insertion. Participant changes lock their conversation through the database guard. A changed participant set causes a fresh transaction retry rather than authorizing an unchecked new member.

Operations sharing a participant identity serialize while these locks are held, including operations in different conversations. This is a conservative authorization tradeoff for the initial model; the synthetic read benchmark does not measure write throughput under contention. A profile missing from the locking snapshot is denied for that operation, even if trusted onboarding inserts it before the next query.

If a restriction or guardian revocation wins the relevant lock first and commits, a waiting operation sees that state and is denied. If the authorized operation has already acquired the protective locks, the conflicting restriction waits until it commits or rolls back. Permissions are checked within the transaction, not in a separate request before writing. The final session check prevents a lock wait from extending an expired session's authority. Listings and aggregate reads use one current SQL snapshot for visibility rather than loading all messages into application memory.

## Repository entry points

The supported server interface is `getMessagingService(headers)`; lower-level repository and persistence modules are internal. A future route can use the established actor and then call:

```ts
const { actor, repository } = await getMessagingService(request.headers);

const result = await repository.createConversation(actor, {
  subject: "Maths tuition enquiry",
  tutorUserId,
  initialMessage: "Could we discuss support for algebra?",
  clientMessageId,
});

await repository.sendMessage(actor, {
  conversationId: result.conversation.id,
  body: "A subsequent plain-text message",
  clientMessageId: anotherClientMessageId,
});
```

This is a server-use example, not a new route or permission to trust a browser-supplied actor. The repository also provides `getConversation`, `listConversations`, `listMessages`, `getUnreadCounts`, `getConversationUnreadCount`, `advanceReadPosition`, `archiveConversation`, `blockUser` and `unblockUser`. List sizes are bounded; knowing a UUID never grants access. Guardian/profile verification setters are deliberately absent from the public repository interface.

## Indexes

| Index / constraint | Purpose |
| --- | --- |
| `messaging_identity(userId)` unique | Resolve a current Better Auth user to one protected messaging identity. |
| Participant composite primary key | Unique membership and the composite sender foreign key. |
| `conversation_participant_identity_status_idx` | Locate a member's conversations by identity/status, with read/archive fields available for visibility/count queries. |
| `conversation_latest_idx` | Stable newest-first conversation ordering by timestamp and UUID. |
| `message_conversation_sequence_key` | Unique ordered messages and bounded sequence keyset/range scans; includes sender identity for unread filtering. |
| `message_sender_client_key_idx` | Sender-scoped idempotency where a client UUID is present. No body text is indexed. |
| `guardian_student_active_pair_idx` | Prevent duplicate pending/verified relationships and locate a current active pair. |
| `guardian_student_student_status_idx` | Find relationships for an intended student. |
| Block primary key and `user_block_reverse_idx` | Check a block efficiently in either direction. |

Primary keys and unique constraints already provide indexes; duplicate indexes are avoided. Authorization is shared by bounded individual reads and set-based list/count queries rather than issuing an N+1 query per listed conversation. Count queries aggregate in PostgreSQL rather than loading message bodies.

## Account deletion, safeguarding and retention decisions

Deleting a Better Auth user deletes their current messaging profile and sets `messaging_identity.userId` to null. It does not cascade through participants, conversations, messages, guardian history or blocks. Stable UUID relationships retain referential integrity without copying the deleted account's name, email, role or authentication data. Ordinary access to arrangements requiring that missing account is denied. Existing SQL account deletion remains possible; it is not blocked by message-author foreign keys.

This is preservation for a future explicit workflow, not a permanent retention policy. Product, privacy and safeguarding decisions remain outstanding for retention duration, justified evidence access, removal/anonymization of message content, export, participant removal, account deletion requests and role/age transitions. Message text itself may contain personal information even after its account link is removed. No retention deadline, permanent deletion/anonymization job, administrator browsing UI or claim of complete safeguarding/legal compliance is introduced.

Future trusted onboarding must explicitly establish confirmed age category, tutor verification, adult guardian eligibility, verified guardian/student relationships and messaging status. Public registration remains unchanged and does not set these fields. Tests use private disposable fixtures; there is no production grant-all-members convenience operation.

## Local verification and deployment

For an existing installation, preserve `.env` and the normal database:

```sh
npm ci
npm run db:up
npm run db:migrate
npm run dev:all
```

The existing runner applies all pending migrations through 016 additively; do not run `db:reset` to install messaging or notifications. Retain the web pre-deploy `npm run db:migrate` and keep credentials private. No new hosted service is needed. Realtime's authentication/socket principal requires the narrow [identifier/membership/policy, recovery metadata and privacy/receipt grants](realtime.md#database-permissions) before ordinary readiness can succeed. That principal needs no message bodies, conversation subjects, emails or business messaging writes; metadata retention requires journal DELETE and state-floor UPDATE, while privacy/receipt routing uses only its listed SELECT columns. The optional email processor uses a separate pool/principal with authoritative recipient-email access and its own [configuration and grants](message-email-notifications.md). A separately restricted web writer also needs receipt writes, notification enqueue/preference rights and the documented invoker-function grants. Apply migrations/grants, verify ordinary realtime readiness and each enabled optional processor's readiness, then release compatible web code.

```sh
npm run messaging:typecheck
npm run messaging:test
npm test
```

Real database tests and the opt-in benchmark require a separate disposable PostgreSQL/PostGIS database. They **never** fall back to `DATABASE_URL`. `MESSAGING_TEST_DATABASE_URL` must use loopback, the exact database name `tutorseekers_messaging_test`, no query overrides/fragments, and no production/Railway environment. Each run creates and drops only its own random schema; fixture guards are unit tested.

For example, privately set a fresh temporary `POSTGRES_PASSWORD` in the shell, then create a new container without an existing named volume:

```sh
docker run --rm --detach --name tutorseekers-messaging-test --env POSTGRES_DB=tutorseekers_messaging_test --env POSTGRES_USER=msg_test --env POSTGRES_PASSWORD --publish 127.0.0.1:55440:5432 postgis/postgis:17-3.7
docker exec tutorseekers-messaging-test pg_isready -U msg_test -d tutorseekers_messaging_test
```

Set `MESSAGING_TEST_DATABASE_URL` privately to `postgresql://msg_test:<URL-encoded-temporary-password>@127.0.0.1:55440/tutorseekers_messaging_test` in that shell. Use `$env:MESSAGING_TEST_DATABASE_URL='...'` in PowerShell or `export MESSAGING_TEST_DATABASE_URL='...'` in a POSIX shell. Then:

```sh
npm run messaging:test:db
npm run messaging:benchmark
docker stop tutorseekers-messaging-test
```

Do not put real credentials, message content or private network/database captures in logs, shell examples committed to the repository, issues or test artifacts. Existing realtime database/browser suites retain their own separate `REALTIME_TEST_DATABASE_URL` safeguards and apply the messaging migrations to verify compatibility.

The benchmark seeds 1,000 synthetic members, 10,000 conversations and 100,000 messages, with every constraint and trigger enabled. It checks the real repository first page/unread results and measures three samples of the actual inbox projection, including approved participant names, preview, unread and capability assertions, plus a filtered unread search. It also captures `EXPLAIN ANALYZE` plans for conversation pages, recent/older messages, total/per-conversation unread, blocking and guardian lookup. It records only aggregate times and plan node/index names, omitting raw conditions, identifiers and content, under ignored `dist/messaging-benchmark/results.json`. Normal tests have no machine-specific elapsed-time assertions. These local measurements do not establish production capacity.

The earlier messaging-foundation run on the local Node.js 24.10 / PostgreSQL 17 disposable fixture on 14 December 2026 passed the full dataset and assertions. Its SQL execution times below exclude planning and network/repository transaction overhead:

| Query | Local `EXPLAIN ANALYZE` execution |
| --- | ---: |
| Member's first 20 conversations | 2.098 ms |
| Conversation's recent messages | 0.070 ms |
| Older sequence keyset page | 0.053 ms |
| Total unread messages/conversations | 3.112 ms |
| Per-conversation unread messages | 0.090 ms |
| Blocking in either direction | 0.058 ms |
| Verified guardian relationship | 0.032 ms |

The actual repository first-page samples were 43.57, 24.43 and 21.29 ms. The complete inbox projection, including approved names, previews, unread counts and capabilities, measured 25.61, 28.91 and 23.02 ms; its filtered unread search measured 25.50 ms. The large message and membership queries used their intended indexes rather than scanning all messages. PostgreSQL chose a sequential scan for the small 100-row guardian table; at this fixture size that was a cheap plan, not evidence that the relationship index was missing. Unexecuted branches of the shared direct/supervised policy can appear in a plan with zero loops. Review fresh plans when membership distributions, participant counts or message volumes change; do not turn these timings into production service-level promises.

The TS-RT-006 run on the same 100,000-message synthetic dataset additionally measured validated notification recipient SQL at 0.428 ms, read-event lookup SQL at 0.402 ms and aggregate unread SQL at 2.424 ms. The recipient store's end-to-end samples were 10.97/10.10/10.07 ms, and the reader store's were 9.58/9.16/9.37 ms. Those queries used the intended indexes without executed sequential scans. These isolated local measurements are evidence for the query shape, not production capacity or latency guarantees.

The TS-RT-007 rerun passed the same 1,000-member/10,000-conversation/100,000-message dataset. The richer created-message lookup executed in 0.403 ms and current-read lookup in 0.340 ms. Complete inbox projection samples were 21.26/21.18/19.98 ms and filtered search took 21.06 ms. The intended indexes were used without executed full message/membership scans; only the tiny guardian relation used a sequential scan. The live browser harness separately records first/all rendered-message convergence and coalesced HTTP counts; see the current handover for its actual measurements.

## Authenticated HTTP API

Route handlers use the existing Better Auth service boundary, transaction-safe repository and current-state permissions. Browser DTOs expose approved display names/roles and current participant addresses, not protected messaging identity records, emails, verification evidence or other participants' read positions. All success and error responses use `Cache-Control: no-store`; inaccessible conversations return a generic unavailable response.

| Method / endpoint | Request / response |
| --- | --- |
| `GET /api/messaging/recipients` | Optional bounded `limit`, opaque `cursor`, authorized `studentUserId`/`guardianUserId`; returns eligible tutor `items`, `nextCursor` and the actor's capabilities/supervision choices. Search requires at least two characters. |
| `GET /api/messaging/conversations` | `folder=all\|unread\|archived`, bounded `limit`, opaque `cursor`, optional `direction=newer` (default older), and optional `inclusive=true` for current-window refresh; returns summaries, own unread counts, `nextCursor`, `previousCursor` and capabilities. |
| `POST /api/messaging/conversations` | `{tutorUserId, subject, initialMessage, clientMessageId, studentUserId?, guardianUserId?}`; returns the saved conversation/message and `idempotent`. |
| `GET /api/messaging/conversations/[id]` | Returns `{conversation}`, including current reply eligibility, the current member's read cursor and decimal-string `readAccessGeneration`. |
| `GET /api/messaging/conversations/[id]/summary` | Optional encoded search header; returns `{conversation,matchesSearch,latestSequence}` after current authorization. The sequence is an exact decimal string; search never enters the URL. |
| `GET /api/messaging/conversations/[id]/messages` | Default 50 messages, optional `beforeSequence` or `afterSequence`; returned messages are ascending by exact bigint sequence, with a bounded continuation cursor. `X-Messaging-Receipts:1` additionally requests a full-body receipt proof and own-only client submission identifiers. |
| `POST /api/messaging/conversations/[id]/messages` | `{body,clientMessageId}`; returns the persisted message and `idempotent`. |
| `PATCH /api/messaging/conversations/[id]/read` | `{sequence,proofs?}`; returns authoritative `{lastReadSequence,unreadCount}` for this member. Sequence-only reads remain private; optional bounded witnesses govern public disclosure separately. |
| `PATCH /api/messaging/conversations/[id]/delivery` | `{proofs}` with 1–8 signed full-body witnesses; returns `{accepted:true,revision}`. Never accepts an inferred maximum received sequence. |
| `POST /api/messaging/receipts` | Up to 50 distinct `conversationIds`, plus an optional selected `window:{conversationId,fromSequence,toSequence}` spanning at most 300 sequence positions. One set-based current-policy projection returns compact coverage and exact latest outgoing status. |
| `PATCH /api/messaging/conversations/[id]/archive` | `{archived:boolean}`; returns `{archived}`. |
| `GET /api/messaging/unread-count` | Returns aggregate `{unreadMessages,unreadConversations}` as decimal strings for the shared authenticated navbar provider. |
| `POST /api/messaging/draft-access` | `{conversationIds}` with at most 20 validated, deduplicated UUIDs; returns `{items:[{conversationId,canRead,readAccessGeneration}]}`. Missing, unrelated and denied identifiers all return `false/null`, without private conversation fields. |
| `GET /api/messaging/sync` | Bounded `limit` (default 100, maximum 200), with opaque cursor only in `X-Messaging-Sync-Cursor`; returns versioned minimal invalidations, candidate cursor and continuation/full-snapshot flags. Current session and read authorization apply on every page. Optional `X-Messaging-Sync-Version:2` preserves receipt-only work as `receipts.changed`; default version 1 maps it to a compatible conversation change. |

Search text is sent as `X-Messaging-Search: encodeURIComponent(text)`, not in URLs or private message body searches. Subject/name filtering, folder selection, unread filtering and access decisions happen in PostgreSQL before keyset pagination. Unknown query/body fields are rejected. Mutations require an exact trusted origin, same-site fetch metadata, JSON content type, bounded UTF-8 input and current identity. Optional expected-user/session headers detect stale account/cookie mismatches; they never authenticate a request.

Per-member limits apply over 60-second windows: browsing 180, recipient search 60, conversation creation 10, replies 30, read updates 120, archive changes 60, unread-total refresh 600, draft-access batches 180, sync 120, delivery acknowledgements 180 and receipt projections 180. Separate allowances preserve ordinary inbox/history capacity across multiple tabs. Migration 008 added the seventh fixed action, 011 the eighth and 012 the ninth; 013/014 extend the same rate table for privacy/receipt actions without cached message counts. Apply all pending migrations before serving the updated web API. HTTP 429 includes `Retry-After`; clients coalesce refreshes and respect the wait. Better Auth's existing authentication limits remain separate. Mutation bodies are capped at 64KiB, while subject/message limits remain 150/10000 Unicode characters.

Creation/reply retries reuse a UUID for the same logical submission and return the saved result only after current authorization. Changed content receives a fresh key. Message persistence and explicit `message.created`/`message.read` PostgreSQL publication share one transaction; events contain minimal identifiers/cursors, never body or subject content. A personal archive change similarly publishes `conversation.archive_changed` in its transaction. Rollback publishes nothing, and idempotent retries do not publish another logical creation/archive signal. These events remain repository-published; migration 009 triggers emit only the existing access-change signal for relevant permission changes.

## Inbox, navigation and reading

Desktop uses a centered two-column workspace with independently scrollable inbox/history and a visible composer. Mobile presents one panel at a time with **Back to messages**. Long subjects wrap inside a bounded, keyboard-focusable scrolling heading, preserving room for history and the send action. Direct links use `/messages?conversation=<uuid>` and browser Back/Forward work without putting names, searches or drafts into URLs. The header/footer remain part of the existing site.

**All** shows accessible non-archived conversations, **Unread** requires incoming unread messages, and **Archived** shows personal archives. Searches are debounced and run across all matching authorized records on the server. Realtime invalidations retrieve authoritative summaries, update previews/timestamps and reorder only matching rows without changing the current selection or filter. Manual **Refresh messages** and **Refresh conversation** remain available during outages. A bounded recovery integrity check also detects silently lost notifications while the tab is visible and online; it does not periodically reload message bodies. A tutor can reply to existing conversations but cannot initiate unsolicited contact. An unavailable account sees an explanation without an invented onboarding link.

An authoritative zero unread count removes that conversation from **Unread** immediately while preserving the selected history, reply composer, unsent draft, URL and keyboard focus. A read in another authenticated device uses the same rule and is private to that member. Mobile keeps the conversation open until **Back to messages** exposes the updated list. **All** retains the fully read conversation, and **Archived** retains its personal archive while updating the count. A later incoming message appears in **Unread** automatically when realtime is available. Archive changes synchronize only the owner's sessions; a new message atomically restores every participant's personal archive and the live summary reflects that current state.

The inbox retains a contiguous window of at most 300 conversations, loaded in 30-row keyset pages. **Load more conversations** reaches older records; **Load newer conversations** retrieves pages evicted from the other edge. No first-page pinning discards an unreachable middle range. Ordering uses full database timestamp precision and the UUID tie-break, including equal timestamps. Refreshing an older window starts at its inclusive current boundary and uses at most three requests of 100 rows, preserving its position rather than resetting to the first page. Search/folder changes reset the window and obsolete responses cannot append to the new scope. Changing a folder preserves an authorized selected conversation, URL and draft; mobile Back remains explicit. A live promotion can move its row outside the current window while its selected history remains available. Current boundary cursors preserve navigation in both directions.

The New message dialog has visible labels, inline field errors, Unicode counters, keyboard recipient navigation, focus trapping/restoration and explicit confirmation before discarding an entered draft. Guardians can enquire on their own behalf or choose an authorized linked student. A minor must retain a verified supervising guardian; all intended participants are shown before sending. Failed submissions preserve content. Reply drafts are held only in account/session-scoped memory, survive conversation switching and are cleared on successful send, leaving Messages, sign-out, identity changes or access loss. A full page refresh can discard unsent drafts. Leaving Messages also erases private content from cached hidden route DOM; returning revalidates the current session before rendering a fresh workspace.

At most 20 retained reply drafts are tracked by conversation UUID and the member's `readAccessGeneration`; draft text and submission keys never enter permission requests, notifications, logs or browser storage. Access invalidations and reconnects use the existing realtime coordinator to check the retained identifiers independently of selection, search, folder, archive or the 300-row inbox window. Complete read denial or a changed generation permanently erases only the affected draft, submission fingerprint and client message UUID. Fresh authorized restoration starts empty. Direct blocking/closure can remove reply eligibility while history remains readable; those drafts survive and are never automatically submitted on restoration.

While verification is pending, the editor remains mounted but its value is hidden, it is read-only and **Send reply** is disabled with the neutral **Checking draft access…** status. Temporary network, abort, rate-limit and server failures keep the unverified body in memory until a fresh matching-generation result succeeds; existing finite retries respect `Retry-After`. After retry exhaustion, the existing **Refresh messages** and **Refresh conversation** controls retry pending checks. Newer invalidations fence older successes. Unaffected authorized drafts retain their focus and caret after revalidation. Ordinary messages, inbox searches, scrolling and pagination do not trigger a batch check of every draft. Migration 011 preserves a content-free revocation generation in PostgreSQL, so the next authoritative revalidation detects a revoke/restore sequence even when transient NOTIFY signals were missed. See the [TS-RT-007B handover](ts-rt-007b-handover.md) for tests, policy-maintenance and deployment requirements.

Enter inserts a newline; **Ctrl+Enter** on Windows/Linux or **Cmd+Enter** on macOS sends a reply, except during IME composition. User text wraps without horizontal page scrolling. Timestamps use UK formatting with exact semantic time values; loading/sending announcements are scoped rather than announcing the complete history.

Read updates require a selected conversation in a visible document and contiguous displayed message progress. Merely loading a list, hidden tab, URL or latest page does not read older unseen incoming history. The long-history path provides a way to reach the first unread range and pages forward without skipping it. Read patches are batched and use authoritative cursor/count responses. Sending alone does not mark previous incoming messages as read, and no public read receipt is displayed.

## Live conversation updates

Durable missed-change recovery is described in the [TS-RT-008 handover](ts-rt-008-handover.md). The existing global authenticated provider captures a private recovery boundary before its first unread/workspace snapshot. After that snapshot it reads changes since that boundary, covering changes committed during initial loading. Reconnect, online/visible/page restoration, generic listener/queue invalidations, gaps and manual refresh can request another cycle. An independent jittered integrity check runs every 60–90 seconds only while visible and online, so a lone silently lost event is eventually repaired under healthy service conditions without another socket event. Browser scheduling, suspended devices, outages and retries can extend this interval.

`GET /api/messaging/sync?limit=100` accepts an opaque cursor only in `X-Messaging-Sync-Cursor`, alongside the existing expected-user/session headers. The default page is 100 journal positions and the maximum is 200. Responses contain only versioned invalidations, a candidate cursor and continuation/full-reconciliation flags. They never contain message bodies, drafts, subjects or participant identities. Current authentication and the canonical conversation read policy apply on every page; lost access becomes a generic workspace invalidation rather than a restricted conversation identifier. Invalid, foreign-session or retired cursors produce a fresh safe boundary and require a bounded full snapshot.

The cursor belongs to one in-memory user/session/tab lifecycle. A page is acknowledged only after the current unread and mounted workspace consumers finish applying it. Snapshot or page failure retains the previous position; logout or identity changes cancel old work. A fixed upper boundary makes each replay cycle finite while later commits remain available to the following cycle. A separate encrypted policy deadline detects a counterpart's automatic ban expiry, which can restore a conversation without a SQL write: once due on the PostgreSQL clock it requires a fresh snapshot. It is never used to order journal positions. Normal realtime notifications retain the existing fast path and do not each call sync. A successful unchanged page before any policy deadline makes no downstream inbox, history or unread requests.

Migration 012 adds content-free journal rows and per-recipient commit-ordered heads, not message storage or an offline sending queue. Retention targets seven days with a hard cap of 10,000 journal positions per member; reaching either boundary retires an explicit prefix and requires full reconciliation for older cursors. Metadata cleanup runs in the existing realtime process. Business messages, read positions, archives, access generations and drafts are never deleted by recovery cleanup. The [recovery benchmark](messaging-recovery-benchmark.md) separates measured local workloads from storage and traffic estimates.

The workspace consumes the existing provider's typed events; it creates no socket. `message:created` identifies a saved message and its authoritative sequence, `conversation:read-position-changed` invalidates only the reader's personal state, and `conversation:changed` invalidates personal archive/access metadata. None carries a body, subject, display name, email or another participant's cursor. Current HTTP authorization decides what the client can retrieve after each signal; an old event never grants access.

A per-workspace coordinator coalesces conversation IDs for 150 ms with a 750 ms maximum wait and minimum one-second start spacing per operation lane. TS-RT-007C uses two fixed lanes with one shared wake timer: at most one conversation/browse callback and one draft-access callback run concurrently. Conversation work starts first when both are due, prioritizes the selected conversation, serializes batches of at most eight summaries and retains dirty follow-up work. More than 100 pending conversation IDs collapse into controlled workspace reconciliation. The summary endpoint checks current search membership and returns the latest sequence. Only selected history requests incremental `afterSequence` pages; unselected conversations update metadata without downloading bodies. Normal message notifications do not trigger a full-inbox refresh or a sync request, and the event queue remains bounded. The separate integrity check does not reload state when its journal page is empty.

Each lane owns its retry deadline and finite budget: up to three retries after the initial attempt, with 1/2/4-second exponential delays and applicable `Retry-After`. Draft 429/503, a hanging response or exhausted draft work cannot hold the conversation lane. Successful browsing cannot reset a draft deadline, and requests sharing the server's browse allowance still respect the existing client bucket. The existing HTTP timeout remains 12 seconds. New invalidations survive older failures and cancellation; reconnect and manual refresh can recover exhausted pending work without polling. Independent inbox-list and unread providers retain their existing single-flight scopes; the two-lane callback bound is not a global TCP/request limit for the whole application.

A credible selected-access invalidation protects its draft immediately. If the selected conversation's own access check fails temporarily or remains unresolved for 750 ms, its history, header details and selected inbox preview are removed from the DOM behind **Checking conversation access…**, while authorized data and reading position remain in memory. A successful current check restores them; authoritative denial performs the existing permanent history/preview/draft/URL cleanup. Ordinary incoming messages and unrelated targeted events do not introduce this protection state. See the [TS-RT-007C handover](ts-rt-007c-handover.md) for measured request ordering, retry and lifecycle evidence.

The coordinator belongs to the authenticated workspace rather than its search/folder key. A selected summary owns a request scope independent of obsolete inbox queries: its current permission/history result still applies after a filter changes, while projection into the inbox requires the matching current search/folder. Selected/account guards reject late work for an old conversation or identity. Confirmed denial clears its history, cached preview, draft and selected URL, cancels outstanding work and announces a generic unavailable message. A delayed earlier successful response cannot revive that state. Temporary network/server failures retain authorized history/drafts in memory and follow bounded retry instead of declaring permanent access loss; unresolved own-access checks protect private DOM as described above.

Direct blocks and closed conversations can remain historically readable while `canReply` becomes false. Migration 010 publishes a minimal committed conversation-capability signal; connected devices fetch current `canReply`, remove the editor and announce a neutral read-only state. Unblocking/reopening restores an editor only after authorization allows it, retaining an otherwise authorized memory draft without submitting it. A server-forbidden send triggers immediate capability reconciliation, never an automatic unauthorized retry or unnecessary history deletion. Supervised/restricted loss still follows the stricter existing read-access cleanup rules.

History merges by persisted UUID, sorts by exact bigint sequence and never deduplicates by body text. A successful local HTTP response and a socket-triggered fetch may arrive in either order; both merge into one saved message. Own messages from another device appear too. Existing drafts, textarea selection, keyboard focus, active conversation and search remain independent of incoming data.

Readers near the latest messages follow new replies. Readers studying older messages keep the first visible message and its offset, including when earlier pages are prepended. A keyboard-accessible **New messages** control reaches the current tail without silently reading offscreen content. Explicit sends in this tab follow the sent reply; another device's outgoing message does not masquerade as that local action. Hidden or inert history cannot advance the read cursor. A scoped polite announcement reports new arrivals without announcing the complete history.

The active history window is bounded to 300 messages. When extending it would discard older unread/anchored content, the client records newer state and offers the explicit New messages action instead of silently replacing that content. Each history cycle loads at most three 50-message pages; a reader following the latest gets a bounded continuation after one second while committed work remains. Older-history readers retain their anchor and choose when to jump. History/visibility state and requests reset with their conversation scope. Drafts survive conversation switching as described above; leaving the workspace, losing access or changing account clears their private state and owned work.

Reconnect, online recovery, PostgreSQL listener recovery and focused access changes reconcile current summaries and selected history through authenticated HTTP. Guardian revocation, membership/account restrictions or session loss clear denied private content and drafts, including cached hidden DOM. Retained drafts compare migration 011's durable participant generation so missed revoke/restore signals cannot revive old bodies. PostgreSQL NOTIFY itself remains transient; migration 012's recipient journal independently detects missed committed changes and repairs current state. It adds no public delivery/read receipt, typing or presence state.

## Explicit local demonstration accounts

Public registration still creates Tutor accounts without messaging eligibility. Use the explicitly invoked fixture to create eight fictional accounts in a **dedicated local** database named `tutorseekers_messaging_development` (or the isolated `tutorseekers_messaging_test` database). It never runs during startup, migration or deployment and never falls back to ordinary `DATABASE_URL`.

Create the approved local development database in your local PostGIS instance, point this shell's `DATABASE_URL` at it, and apply all pending migrations. Preserve your normal `.env` and normal database. Then set the same URL explicitly for the fixture and privately supply a 12–128 character development password:

```powershell
# DATABASE_URL must explicitly name the separate approved local development DB.
$env:MESSAGING_SEED_DATABASE_URL = $env:DATABASE_URL
$seedPassword = Read-Host 'Choose a local fixture password' -AsSecureString
$seedPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($seedPassword)
try { $env:MESSAGING_SEED_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($seedPointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($seedPointer) }
npm run db:migrate
npm run messaging:seed:local
Remove-Item Env:MESSAGING_SEED_PASSWORD
npm run dev:all
```

The utility uses supported Better Auth registration/sign-in and password hashing. It does not print/store plaintext credentials, reset existing credentials or create an authentication bypass. A seed-only ownership manifest reserves fixture IDs; an unrelated existing account at a fixture address causes refusal. Reruns reuse owned accounts and deterministic message keys, preserving conversation/message counts. Removing an owned account is not silently repaired by reconnecting its old messaging identity.

| Fictional member | Login address | Purpose |
| --- | --- | --- |
| Rowan Ellis | `ts-msg-003.tutor@example.test` | Verified adult tutor; replies only |
| Priya Shah | `ts-msg-003.tutor2@example.test` | Second verified adult tutor |
| Alex Morgan | `ts-msg-003.student@example.test` | Eligible adult student |
| Jamie Morgan | `ts-msg-003.guardian@example.test` | Eligible guardian linked to Taylor |
| Taylor Morgan | `ts-msg-003.minor@example.test` | Eligible under-18 student |
| Casey Bell | `ts-msg-003.unrelated@example.test` | Unrelated guardian |
| Quinn Reed | `ts-msg-003.unverified@example.test` | Unverified tutor |
| Morgan Lane | `ts-msg-003.restricted@example.test` | Restricted messaging account |

Use the password entered above for each account. The fixture contains adult, guardian and supervised enquiries, unread replies, an archive and 66-message history. To test a two-account exchange:

1. Sign in as Alex in one browser profile and Rowan in an independent/private profile.
2. As Alex, open Messages → New message, search **Rowan**, select the tutor, enter a subject/body and send.
3. As Rowan, open Messages; the new row appears automatically while realtime is connected. Select that conversation, write a reply and send.
4. As Alex, keep the conversation open and read the automatically retrieved reply. Scroll older before another reply to verify the stable position and New messages control. Reload to verify the saved read position.
5. Archive and restore Alex's conversation; Rowan's inbox remains unchanged.
6. Sign in as Jamie or Taylor to inspect supervised contact. Casey must not access that history.

The fixture refuses production/Railway execution, remote/effective remote connections, URL overrides, unapproved database names and account collisions. It never resets a database or modifies unrelated accounts. Its manifest is created only by the explicit local utility, not a production migration or public eligibility endpoint.

## Messaging browser verification and realtime limits

`npm run messaging:test:browser` uses the installed Chromium/Edge through the existing `playwright-core` dependency. It requires `MESSAGING_TEST_DATABASE_URL`, a reserved `MESSAGING_BROWSER_WEB_URL` such as `http://localhost:3000`, and a production web build. Set `MESSAGING_BROWSER_EXECUTABLE` if Edge is installed elsewhere. Stop other watchers before reserving the port.

```powershell
$env:NEXT_PUBLIC_REALTIME_URL = 'http://127.0.0.1:3001'
npm run build
$env:MESSAGING_BROWSER_WEB_URL = 'http://localhost:3000'
# Set MESSAGING_TEST_DATABASE_URL privately to the disposable test DB.
npm run messaging:test:browser
```

The guarded harness applies migrations in its own random schema, seeds the supported fictional accounts, starts the production web application, uses independent browser contexts and removes its schema/processes afterward. It deliberately does not start realtime, proving the HTTP workspace remains usable during a realtime outage. Screenshots contain only these fictional fixture records and are saved under ignored `dist/messaging-browser/screenshots/`; no cookie, password, private response or network trace is captured.

TS-RT-007D waits for the visible account form and a real signed-out session before the next authentication, avoiding duplicate account navigation after sign-out. Mobile geometry is measured after fonts, sending/access state and consecutive animation-frame dimensions settle; the 390 × 844 viewport, full long subject/message and 120 px history minimum remain unchanged. Independent cleanup phases and explicit authentication prerequisites prevent a failed shared scenario from silently corrupting later checks. Validate both messaging browser commands three consecutive times each, sequentially against the same production build with fresh isolated fixtures. The [stabilisation handover](ts-rt-007d-handover.md) records the actual outcomes and any limitations; no application styling or authentication behaviour is changed.

The shared unread provider obtains the authenticated HTTP total initially and after successful local reads even without realtime. With realtime available, validated `message.created` signals target eligible recipients, and `message.read` signals target only the reader's own sessions. The browser event is exactly `message:unread-count-changed` with `{version:1}`. It contains no count, message metadata or read receipt; one shared provider per tab coalesces invalidations and refetches PostgreSQL totals. Counts remain decimal strings, zero differs from unknown, totals above 99 display 99+ with the exact accessible label, and sign-out/account switching cancel and clear old private state. See [live unread counts](realtime.md#live-unread-counts) for retry, recovery and database permissions.

`npm run messaging:test:live` additionally requires `MESSAGING_BROWSER_REALTIME_URL=http://127.0.0.1:3001` and the same guarded messaging test database. Compile `NEXT_PUBLIC_REALTIME_URL` to that realtime origin, stop other servers on the reserved ports, then run the command. It starts the actual realtime service and production Next.js application in its own isolated schema. Independent authenticated contexts exercise bidirectional/new conversations, socket-before-HTTP merging, previews/search/order, drafts/carets, older-history anchors, modal-hidden reading safety, read/archive synchronization, guardian revocation, reconnect and the earlier badge/auth/outage cases. It performs 10/25-message and multi-conversation bursts with aggregate request/order/duplicate measurements under ignored `dist/messaging-live-browser/performance.json`; no machine-speed threshold establishes correctness.

Fictional header and live-workspace screenshots at 360/390/768/1024/1440 px are saved under ignored `dist/messaging-live-browser/screenshots/`. Large-count and burst fixtures use authenticated server repository writes without changing public HTTP limits. Screenshots contain only fictional data; no network traces or response bodies are retained. Installed headless Edge reports all tabs visible even after tab activation/minimization, so the browser hidden-reading case uses the real inert modal; unit visibility coverage and a manual background-tab check complement it.

The [TS-RT-007A corrective handover](ts-rt-007a-handover.md) maps all 22 corrective acceptance criteria to evidence. Its live browser additions cover delayed summary/filter/revocation races, direct block/unblock and close/reopen across independent devices, forbidden-send recovery and 330-conversation forward/back/live pagination. The [TS-RT-007 handover](ts-rt-007-handover.md) retains earlier measurements. The [TS-RT-008 handover](ts-rt-008-handover.md) covers durable invalidation replay and bounded current-state recovery, preserving those regressions and TS-RT-007D stabilization. TS-RT-009 adds ephemeral typing and TS-RT-010 optional adult presence through the existing connection; neither activity stream enters durable recovery.

## Typing indicators

In a currently communicating direct or supervised conversation, genuine edits display the other authorised participant names above the reply composer. One person reads “Alex is typing”; two read “Alex and Sarah are typing”. Multiple tabs/devices aggregate into one participant, and the sender never sees their own activity. Names come only from the selected conversation's existing authorised participants; unknown identifiers are ignored.

The first edit publishes immediately, continued input refreshes at most every three seconds and four seconds without input stops. Clear, submit, switch, navigation, hidden state, logout and access loss stop activity; restored drafts and reconnect never resume it. Independent eight-second server and ten-second receiving-client expiry cover lost stops. Optional typing failures do not change ordinary authenticated HTTP submission, idempotency, drafts or durable recovery.

Typing visibility requires current reply permission. Direct blocks and closure suppress activity while existing historical read access remains governed by the original policy. Supervised activity requires the complete current tutor/student/verified guardian arrangement. Neither sender nor recipient can select a private supervised audience. The server authorises admitted starts and refreshes with existing permission metadata and protected user routing, using bounded in-memory rate/queue/state controls.

Typing signals contain only conversation/version and server-derived participant/state/ordering fields. No body, length, cursor, keyboard input or extra personal information is transmitted or persisted. Typing never creates a message or recovery record, changes a timestamp, reorders the inbox, marks a message read, changes an unread count or sends PostgreSQL NOTIFY. No browser storage, migration, dependency or additional service is added.

The stable, non-focusable status uses polite atomic announcements for meaningful participant changes. Decorative dots respect reduced motion. Refreshes do not repeat status announcements or move focus, caret or history position. Run `npm run messaging:test:typing` with the same guarded database/origin setup as the live browser suite and a matching production build. See the [TS-RT-009 handover](ts-rt-009-handover.md) for results, screenshots and manual checks, and the [typing benchmark](messaging-typing-benchmark.md) for measurements and limitations.

## Optional online presence

Account **Privacy** provides **Show when I’m online**, disabled by default for existing and future accounts. Only an eligible adult with the existing trusted server-side adult age category can enable it; this feature does not verify an age or permit changing the trusted profile. Under-18 members never publish presence. They may see an opted-in eligible adult's status in an authorised supervised conversation, using the same complete tutor/student/verified guardian relationship required for current communication.

Selected conversation participants display **Online**, **Away** or **Offline** with text as well as colour. Direct inbox avatars have an accessible status indicator for visible rows. Current server grants, known non-self participant data and communication permissions are required. Direct blocks, closed/restricted conversations, removed supervision or opt-out hide the indicator even when past messages remain readable. Hidden, unknown, expired and unauthorised status display nothing, rather than Offline. No last-seen time or reason for hidden status is disclosed, and updates neither announce constantly nor move keyboard focus, caret, drafts or history anchors.

The account API is separate from messaging writes:

| Method/path | Request | Authoritative response |
| --- | --- | --- |
| `GET /api/account/privacy` | No body | `{eligible,shareOnlinePresence,version}` |
| `PATCH /api/account/privacy` | Exactly `{shareOnlinePresence:boolean,version:string}` | The same saved settings DTO |

`version` is a canonical nonnegative int64 decimal string. The current Better Auth user owns every request; existing expected-user/session headers fence account switches. Reads are no-store and same-origin authenticated; PATCH additionally requires same-origin JSON and a body no larger than 1KiB. Separate per-member allowances are 120 reads and 30 writes per minute. HTTP 409 `PREFERENCE_CONFLICT` refreshes current settings and requires an explicit user retry; it never automatically replays an outdated opt-in. Ineligible opt-in returns 403. The checkbox continues to show the last confirmed saved value during saving/failure, and private preference updates synchronize that owner's devices. Opening Privacy performs an authoritative GET; global presence initializes from the same socket's private preference event without a second HTTP fetch.

The existing provider sends only minimal activity/visibility/subscription fields. Genuine ordinary input is coalesced to at most one report per 60 seconds; it contains no input contents. Five minutes of inactivity or 30 seconds hidden changes Online to Away. The last unexpected disconnect has a 15-second grace; another active device keeps the account Online. Current batched permission renewal occurs server-side every 60–75 seconds with a 90-second lease, and the receiver independently hides unconfirmed state after 120 seconds. The client watches the selected conversation first and visible inbox rows plus 80px overscan, capped at 50 conversation subscriptions. Presence never sends a draft, creates a message, marks history read, alters unread totals, reorders the inbox or participates in durable recovery.

Migration 013 introduced lazy explicit sharing preference/version; absent means false/version 0. It adds no activity records or automatic opt-in, and the presence lookup itself uses its original three-column SELECT grant. Current deployments also need migration 014's [privacy/receipt grants](realtime.md#database-permissions) for the updated service. Ordinary activity creates no SQL, NOTIFY or persistent history. Run `npm run messaging:test:presence` with the same guarded database/origin setup and matching production build as the live suite. See the [TS-RT-010 handover](ts-rt-010-handover.md) for its historical validation and deployment evidence, [realtime contract](realtime.md#optional-online-presence) for scopes/limits, and [presence benchmark](messaging-presence-benchmark.md) for measured costs and resource bounds.

## Message delivery and optional read receipts

An outgoing message is **Sent** only after server persistence is confirmed. **Delivered** means another authorised recipient has fetched the full body, applied it to its owned selected-history state and acknowledged that exact coverage. Presence, previews, Socket.IO delivery, a sender's second device and a large maximum sequence are not delivery evidence. Read requires both receipt delivery and the recipient's explicit read-sharing consent. Public receipt eligibility is narrower than historical read permission: both members must satisfy the existing trusted adult/current direct send policy. Supervised conversations, under-18/unknown-age accounts and currently blocked, closed or restricted arrangements publish no public receipt.

**Send read receipts** is independently disabled by default. New clients negotiate `X-Account-Privacy-Version:2`: GET returns exactly `{eligible,shareOnlinePresence,sendReadReceipts,version}`; PATCH accepts `version` and one or both boolean settings, preserving every omitted setting. Both settings share the same optimistic concurrency version. The default version-1 API above retains its exact three-field response and presence-only PATCH body for old clients. A stale version returns 409 and requires a fresh GET plus explicit retry; it cannot silently restore an old opt-in. Existing private `presence:preference` packets remain unchanged.

Negotiated history responses carry `receiptProof:{proof,fromSequence,toSequence}` only for authorised full bodies, with `clientMessageId` only on the viewer's own messages. Negotiated summaries/previews add the exact message UUID/sequence needed to associate a receipt with that outgoing preview. Headerless responses retain their original shape. A proof is signed with a domain-separated key derived from the existing auth secret and binds the authenticated user/session through an HMAC, conversation, actual sequence coverage, read-access generation, communication-policy generation and observed read-consent generation. It contains no body, protected identity or raw user/session ID. No arbitrary TTL expires legitimate content during a long study session: the current database session and generations are checked on use.

The client acknowledges applied incoming body batches after 350ms, with at most eight witnesses per request and one owned delivery request in flight. It preserves exact sequence gaps and does not issue one acknowledgement per render. Genuine visible-read observation retains its original witness; a later preference change or body refetch cannot upgrade an earlier OFF observation. The server only discloses `(previousPrivateCursor,newPrivateCursor]` intersected with current valid witness coverage. Sequence-only legacy reads, an OFF witness released after enable, an old ON witness released after OFF→ON, and no-op private cursor updates cannot disclose previous reads. A stale read witness still permits the valid private read update, without public delivery/read side effects.

Coverage is durable `int8multirange`. Loading 950–1000 cannot deliver 1–949. A mixed applied page can retain its genuine full-body interval internally, but an own-only acknowledgement cannot change receipt state. Public projections expose only the requesting viewer's actual outgoing positions. Read starts with witnessed incoming coverage; internal compression may bridge a fully populated receiver-own gap of at most 100 sequence positions, checking at most 512 candidate gaps in one indexed metadata query. A missing position or unwitnessed peer message prevents that bridge. These neutral own positions are never public activity evidence; a 1,000-message alternating-author regression remains compact without disclosing the receiver's own messages.

Each delivered/read set has a 256-fragment bound. Remaining excessive fragmentation retains confirmed evidence and conservatively declines new disjoint coverage rather than filling an unreceived peer gap or aborting a valid private read. Current proof/coverage is retired across relevant permission changes, including direct blocks and closure that intentionally retain historical private reads. Disabling read sharing hides prior Read immediately on reconciliation; re-enabling starts a fresh disclosure generation and never restores historical read coverage.

The batch receipt response contains one generic result for each requested ID: `{conversationId,available,revision,policyGeneration,disclosureGeneration,delivered,read,latestOutgoing}`. Unavailable/nonexistent/unrelated IDs have the same false/zero/empty/null shape. Coverage is returned only for the selected bounded window, and `latestOutgoing` is an exact UUID/sequence/status tuple only when the latest message belongs to the viewer. No peer's raw private read cursor, activity timestamp or explanation for unavailable status is returned. Unconfirmed receipt status remains Sent/unknown. Current generation/revision and request ownership prevent late responses restoring withdrawn state.

Receipt changes use the existing protected connection and durable invalidation journal. Receipt-only recovery reconciles metadata without unread refreshes, body reloads, normal inbox work or draft checks. HTTP messaging and finite retries remain available during socket outages. Apply migration 014 and the [narrow grants](realtime.md#database-permissions) before realtime, verify `/ready`, then deploy web; preserve additive schema/data on rollback. Existing `.env`, authentication, one-replica deployment and old presence/typing behavior are unchanged by TS-RT-011. See the [receipt handover](ts-rt-011-handover.md), [benchmark methodology/results](messaging-receipts-benchmark.md), and the guarded local fixture instructions above. Run `npm run messaging:test:receipts` only against the explicitly disposable local test database and a matching production build.

## Optional browser notifications

Account **Notifications** provides **Browser notifications**, disabled by default for new and existing accounts. Eligible adult students, verified adult tutors and adult parents/guardians may opt in using current trusted server eligibility. Under-18, unknown-age and otherwise ineligible accounts cannot register; an administrator role grants no exception. Guardians receive generic reminders only for supervised conversations they are currently authorised to participate in. The account setting shares the existing privacy concurrency version while preserving presence, read-sharing values and their legacy API contracts.

Account consent, native browser permission and device registration are separate states. Enabling the account does not prompt or subscribe the browser. **Enable notifications on this device** requests permission only from that explicit action; registration is confirmed only after the authenticated API and local worker ownership agree. Loading, sign-in, reconnect and restored drafts never prompt. The interface distinguishes unsupported, default, granted, denied, pending, registered and failed states, with explicit retry/refresh controls. Supported iPhone/iPad environments require a Home Screen web app; installation is optional for ordinary messaging. See the [platform guidance](browser-push-notifications.md#browser-and-platform-limits).

**Disable notifications on this device** preserves other devices. **Disable notifications on all devices** withdraws account consent and cancels pending work. Registrations belong to the current account and session; opaque generation checks fence delayed responses and replacements. Authentication changes block local ownership immediately and await bounded worker clearing before credentials change. Server-side session deletion, expiry and fresh dispatch checks protect independently of browser cleanup. A different account never inherits another account's enabled device.

Notifications use only **TutorSeekers** and **You have a new message.** or **You have new messages.** They contain no message contents, subject, participant identity or exact unread total. The same-origin service worker has no fetch interceptor or authenticated response cache; its IndexedDB contains only bounded opaque ownership/generation/deduplication metadata. A click closes the notification and navigates to generic `/messages`, where current authentication and messaging permissions still apply. Previously accepted or displayed notifications cannot always be recalled after a later withdrawal.

Only eligible new committed incoming messages create notification work. Processing runs after commit in a separate bounded lane of the existing persistent service, with delayed consolidation, finite retries and fresh unread, subscription, session, block and safeguarding checks. Historical READ access alone does not authorise push. Provider acceptance, service-worker display and notification interaction never establish **Delivered** or **Read**; the existing applied-body and genuine visible-reading rules remain authoritative. Typing, presence, receipts, read positions, archive changes and durable recovery replay create no push intent.

Use `npm run messaging:test:push` only with the guarded disposable local database, fictional accounts and a matching production build. Controlled encrypted transport and simulated worker events are identified separately from native browser permission/registration; they do not prove external vendor delivery or mobile OS display. The [operational guide](browser-push-notifications.md) covers configuration, migration 015, grants, limits, deployment and credential rotation. The [TS-RT-012 handover](ts-rt-012-handover.md) records current verification results and limitations; no production deployment or external delivery is claimed here.

## Optional email notifications

Account → Notifications includes **Email notifications**, default off for both existing and new accounts. Only a currently eligible adult with a verified account address may enable it. The saved preference is independent of Browser notifications, presence and Send read receipts. A shared CAS version prevents one setting from overwriting another, while a separate email generation invalidates cancelled work. Disabling cancels pending delivery account-wide; enabling again does not revive cancelled or historical notifications.

New committed incoming messages create durable email intents in their existing transaction; a rollback or idempotent repeat creates no orphan or duplicate intent. After the oldest still-eligible message has remained unread for the configured delay (15 minutes by default), a recipient-level batch consolidates conversations. Later arrivals do not continually postpone the initial due time. Successful coverage prevents repeated reminders for the same messages; incoming work arriving during delivery stays separate. Defaults permit a 60-minute interval and three notifications per rolling 24 hours. Frequency-limited work is deferred and rechecked.

The existing realtime process hosts the bounded email worker with its own pool and `/email/ready`. It requires no signed-in browser, push subscription or online-presence signal. Current private read state, verified address, account eligibility, complete canonical SEND permission, blocks, membership, suppression and safeguarding are checked before dispatch. Reading on another device prevents pending delivery even with public read receipts disabled. A successful push does not suppress an unread email. Guardians receive only their own authorised participant notifications; no address is inferred or substituted.

HTML and plain-text mail contain generic TutorSeekers wording and fixed authenticated Messages/settings links, never message bodies, excerpts, conversation subjects or participant details. Notification links preserve only allowlisted local destinations through the existing password/Google sign-in flow; no inbox authentication token is generated. Provider acceptance establishes neither Delivered nor Read. Resend retries use a stable provider idempotency key, and verified bounce/complaint events correlate to recorded sends rather than trusting arbitrary recipient fields. Local logging is capture-only and cannot silently count as successful production delivery.

Use `npm run messaging:test:email` with the guarded disposable database setup and matching production build; automated providers do not send real emails. The [email operational guide](message-email-notifications.md) covers exact variables, Resend/DNS/webhooks, grants, controlled-clock tests, retries, uncertainty/frequency limits, retention and rollback. The [TS-RT-013 handover](ts-rt-013-handover.md) records commands, results and limitations; external sending configuration remains an operator task.
