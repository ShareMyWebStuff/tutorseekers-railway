# Chat room architecture and management

## Current-room message search (TS-CHAT-020)

**Search messages** in the chat header opens a desktop panel or responsive sheet.
Submit keywords explicitly with Enter or Search; optional UTC date filters and
My messages only narrow the current permitted room history. Results use whole
word PostgreSQL full-text AND matching, safe excerpts and stable opaque paging.
Selecting a result retrieves a bounded, currently authorised context window;
Return to latest restores live history while retaining the unsent draft.
Search and context do not automatically mark intervening messages read. Closing
search leaves automatic read marking paused until deliberate history interaction
or Resume live reading. Blocking, removals, lost access and reconnect uncertainty
withdraw protected previews. See the [search handover](ts-chat-020-handover.md)
for precise parser limits, UTC date semantics, grants, API and rollout procedure.

Group message spam and content controls (TS-CHAT-019) are independently disabled
by default. See [configuration, enforcement and rollout](ts-chat-019-handover.md).
They cover both canonical persistence and the web send API, preserve original
message text and authorised UUID retries, and never apply to reports or review
notes. Apply migrations 034 and 035 and the reviewed restricted grants before
enabling spam controls on every web instance. See the
[deployment and cleanup correction](ts-chat-019a-handover.md) for the narrow
locking privilege, immutable metadata guard and bounded indexed retention query.

## Message reporting and moderation (TS-CHAT-014)

An authorised incoming message offers **Message actions → Report message**. The responsive dialog shows only a limited current preview, category and optional plain-text information (required for Other). Submission uses the original room context and a retry UUID; acknowledgement stays open until dismissed. Opening the menu/dialog pauses automatic read observation while preserving the conversation, draft and scroll anchor. Reporting does not block an author or publish anything into chat.

Eligible investigators use `/chat-rooms/[roomId]/moderation`; administrators use `/admin/chat-rooms/reports`. Queue filters, bounded case pages and outstanding **case** counts are independent of group unread counts. Metadata contains no message bodies or report explanations. Reading one target requires an explicit audited inspection; reporter identities and potentially identifying explanations require a separate administrator inspection. Author/reporter conflicts and current hierarchy, safeguarding, membership, blocking and session policy remain authoritative.

Soft removal preserves migration 017's immutable original message and records separate moderation state. Ordinary history, pagination, reconciliation and send retries return a safe placeholder; monotone per-message revisions fence delayed browser responses. Reconciliation repairs retained older history without resetting room admission, typing, occupancy or the reading window. Removal excludes the target from unread eligibility and withdraws its optional notification contribution; restoration neither rewinds a cursor nor sends a new-message alert.

Apply additive migration 031 and reviewed grants, then update **every** message-reading web/realtime path before setting `CHAT_ROOM_MODERATION_ENABLED=true`. Keep that write gate off during a mixed-version rollout. A rollback must retain moderation/audit records and compatible visibility filtering; disabling the gate does not make an old reader safe. See [message moderation](chat-room-moderation.md), [administrator navigation](chat-room-administration.md) and [tutor navigation](tutor-room-management.md) for operational details. Earlier ticket sections retain their original scope and evidence.

## Group in-app notifications (TS-CHAT-013)

Account settings and joined-room workspace controls now offer independent global notification, optional sound, privacy content and persistent room mute preferences. Muting preserves all message, unread, occupancy and typing behaviour. Only newly committed authorised incoming messages can produce a bounded in-app alert; the unread invalidation is unchanged. Apply additive migration 030 and reviewed grants, update compatible realtime consumers, then web. See [group notification architecture](chat-room-notifications.md) and [handover](ts-chat-013-handover.md).

## Unread corrections (TS-CHAT-012A)

Normal automatic reads require at least 60% of the message's own rendered height and width within the usable conversation, browser and ancestor clips. Oversized messages require a meaningful viewport and contiguous observed coverage from their top through their bottom; a clipped first strip is insufficient. Small/unsupported presentations retain explicit read controls. The New messages divider follows the current authoritative loaded peer boundary and disappears at zero; its entry scroll anchor is separate.

Another participant joining/leaving no longer clears an unchanged viewer's unread summary or conversation authority. Migration 029 gives the existing internal notification a precise affected account; that account is still fenced immediately. Room-wide configuration, owner eligibility, blocking and uncertain recovery retain conservative resets. Browser hints remain content-free and account-private.

Update all realtime listeners to understand the new internal event before applying **029_chat_room_member_unread_invalidation.sql**, then update web. Old realtime binaries do not understand the new emission. No data backfill, cursor change, table, index or new service is introduced. See the [corrective handover](ts-chat-012a-handover.md) for reproductions, permanent regressions, measured validation and rollout/rollback constraints.

## Persistent unread state (TS-CHAT-012)

The account navigation and joined-room directory badges now show exact eligible unread group messages, capped visually at 99+ with the full accessible count. Private Messages totals are independent. The global total includes every currently readable joined room, including rooms outside the current search or page. Counts stay private decimal strings and are not derived by sequence subtraction.

Opening a conversation begins at its first eligible unread message using bounded existing history pages and a New messages divider. Messages advance the saved membership cursor only after visible, focused presentation of a contiguous unread peer prefix. Hidden tabs, outgoing messages and received events do not clear a backlog. Go to unread messages returns to the current boundary; Mark all as read uses a server-issued snapshot so newer concurrent messages remain unread.

The existing socket supplies content-free invalidations. PostgreSQL restores exact counts after sign-in, refresh, reconnect, listener recovery and extended offline periods; a bounded visible-page integrity refresh also recovers a missed final hint. No persistent browser cache, per-recipient message rows, extra socket or external service is added. Existing members retain their prior read cursors and eligible historical backlog.

Apply migration 028 for independent unread rate-limit categories, then update realtime and web. Room history policy, bilateral blocking, safeguarding, read locks, private messaging, typing and occupancy remain in force. See the [TS-CHAT-012 handover](ts-chat-012-handover.md) and [unread benchmark guide](chat-room-unread-benchmark.md) for contracts, deployment, rollback and executed evidence. Earlier ticket sections below retain their historical scope.

TS-CHAT-001 introduced the internal PostgreSQL/TypeScript domain for persistent rooms. TS-CHAT-001A corrected individual blocking, historical moderation authority, voluntary departure and draft membership integrity. Those foundation tickets exposed no chat page or HTTP endpoint. The [foundation handover](ts-chat-001-handover.md) and [corrective handover](ts-chat-001a-handover.md) retain their historical implementation and validation evidence.

TS-CHAT-002 adds administrator-only pages and authenticated HTTP operations for room configuration, lifecycle and safe metadata oversight. It preserves the earlier permissions and database corrections. Member navigation and room information arrive in TS-CHAT-004 below; participation interfaces, live group transport and group notifications remain deferred. Private direct/supervised messaging remains a separate domain with its original rules and tables. See the [administrator guide](chat-room-administration.md) for operator instructions and the [TS-CHAT-002 handover](ts-chat-002-handover.md) for its execution evidence and limitations.

TS-CHAT-003 adds current eligible tutors' own-room creation and management through **Dashboard → My Teaching Rooms**. Its server boundaries separately enforce tutor eligibility, protected ownership and room policy. See the [tutor guide](tutor-room-management.md) for local/manual instructions and the [TS-CHAT-003 handover](ts-chat-003-handover.md) for its recorded evidence. Earlier handovers retain their historical results.

TS-CHAT-003A makes three focused corrections: suspended rooms cannot be archived without explicit administrator restoration; temporary authority failures conceal/inert management forms without discarding their in-memory state; and new creation audits record validated initial draft/active status. The [corrective handover](ts-chat-003a-handover.md) records current execution evidence separately from earlier tickets.

## Member directory (TS-CHAT-004)

Sign in through `/account`, then choose **Chat Rooms** between **Messages** and **Lessons** in the account navigation. The Chat Rooms badge counts eligible unread group messages across all readable joined rooms, independently of the existing private Messages badge. The header provides a keyboard-accessible compact menu on small screens.

| Route | Purpose |
| --- | --- |
| `/chat-rooms?tab=my-rooms` | Current authorised active memberships, including private and approval-required rooms |
| `/chat-rooms?tab=community` | Discoverable platform-owned community rooms |
| `/chat-rooms?tab=tutors` | Discoverable tutor-owned rooms |
| `/chat-rooms/[roomId]` | Current authorised room information; no message history or composer |
| `/chat-rooms/[roomId]/chat` | TS-CHAT-008 authorised persistent group conversation workspace |

The directory uses actual PostgreSQL records. Viewing it does not insert production example rooms or enrol anyone; TS-CHAT-006 adds deliberate membership actions below. **Manage my rooms** links eligible tutors to the existing tutor management pages. Current administrators receive their separate management shortcut, without ordinary member access through administrator status alone.

Access requires a currently authenticated eligible adult student, parent/guardian or verified tutor with enabled messaging and no applicable account restriction. Unknown-age, under-18, unverified-tutor and administrator-only accounts do not gain group access. Unsupported supervised rooms remain unavailable. Ineligible accounts receive an informational state without room records.

Community and Tutor Rooms apply canonical audience, owner eligibility, visibility, lifecycle, membership restriction and bilateral owner-block policies before pagination. Public and approval-required active or locked rooms may be discoverable; private rooms are concealed from non-members. An unrelated block between other members does not disable discovery. A newly published eligible room appears on the next directory request without application changes.

My Rooms requires actual active membership and current reading permission. Removed, restricted, banned or former membership does not suffice. Draft, suspended, expired, unsupported and ineligible-owner rooms are excluded from every section. Archived rooms are excluded from this active directory and its details, without altering the foundation's historical reading rights. A later history interface must explicitly authorise and present those rights.

Cards show safe room metadata, host display name, visibility, joined state, active membership count and capacity. **Full** does not remove an existing member's access. **Locked** indicates read-only availability. Membership counts include compulsory tutor owner places. Joined cards also show the account's independent unread message badge; opt-in online occupancy belongs to the conversation.

Details independently recheck current discovery or active-membership reading permission. Management authority alone cannot authorise this member page. Missing, malformed and inaccessible room IDs share the same server-rendered unavailable page and HTTP 200 response with no-index metadata. These expected results render directly within the streamed page; they do not interrupt its React boundary or distinguish private resources. Temporary database failures have a separate safe retry state. The details show permitted configuration, rules, audience, posting policy, expiry and joined state; they exclude protected identities, account emails, member lists, internal versions, moderation/audit records, message previews and read state. Viewing a room does not create membership or advance a read cursor.

Results use 12-room keyset pages, with name/UUID ordering for My Rooms and Community Rooms and existing creation-time/UUID ordering for Tutor Rooms. Cursors are opaque and scoped to the viewer and selected section. Directory links and the details return link preserve the section and page; browser navigation remains available. Invalid sections/cursors receive a safe recovery link.

Protected pages use current server authority and full document navigation rather than shared caching. Account invalidation and browser page restoration conceal old protected content and obtain fresh authority. Returning to a previously backgrounded page also rechecks through a fresh request; there is no directory polling or additional realtime connection.

For local verification, apply pending migrations with `npm run db:migrate`, start the existing local application, and sign in with a deliberately provisioned eligible test account. Existing local chat fixtures are opt-in through `npm run chat:seed:local`; never run seeds against production. Use administrator management to publish platform rooms or eligible tutor management to create tutor rooms. Public directory access never replaces those management workflows.

Automated checks are `npm run chat:typecheck`, `npm run chat:test`, `npm run chat:test:db`, `npm run chat:test:directory`, `npm run lint` and `npm run build`. Database/browser checks require the existing disposable `CHAT_TEST_DATABASE_URL` fixture conventions. Current results, screenshot paths and manual steps are recorded in the [TS-CHAT-004 handover](ts-chat-004-handover.md).

TS-CHAT-005 extends this directory with the search and filters below, and TS-CHAT-006 adds joining/leaving. Approval requests, invitations, participant lists and actual group messaging remain future work. There are no inactive placeholder chat controls, real notifications or additional services in these directory tickets.

## Room search and filters (TS-CHAT-005)

Use the search area beneath the directory sections to submit a keyword with **Search** or Enter. Search is explicit: typing does not query the database. The permitted fields are room name, description, subject, education level and the approved tutor display name. Private account identifiers, email, messages, other members' records and moderation notes are not searchable.

Search accepts at most 100 Unicode characters after normalisation, trims surrounding whitespace and matches without case sensitivity. Apostrophes, Unicode and SQL wildcard characters are treated as literal text. Search and every selected filter apply together before the 12-room page limit.

Unicode comparison requires a UTF8 database whose default locale passes `npm run chat:check:locale` on the intended `DATABASE_URL`. This read-only check reports database locale/provider, collation versions and actual NFC, accented/non-Latin case, option deduplication and literal-search probes. PostgreSQL 17 with `C.UTF-8` passes the verified configuration; plain `C` fails accented comparisons and is unsupported. Check the actual Railway database rather than assuming its locale. The command changes no collation or application data; assess an unsupported configuration separately before rollout.

| Parameter | Meaning |
| --- | --- |
| `tab` | `my-rooms`, `community` or `tutors` |
| `q` | Keyword search |
| `subject` / `level` | Subject and education-level metadata |
| `visibility` | `public`, `approval_required`, or `private` within My Rooms |
| `availability` | `available`, `full` or `locked` |
| `membership` | `joined` or `not_joined` outside My Rooms |
| `sort` | `newest`, `oldest`, `name_asc` or `name_desc` |
| `cursor` | Opaque continuation for the current account, session and normalised criteria |

An omitted filter means all permitted values. Omitted sorting preserves the section default: name A–Z for My Rooms/Community Rooms, existing creation time newest first for Tutor Rooms. Explicit sorts use the existing creation timestamp or room name, with UUID as the deterministic tiebreaker. No publication timestamp or popularity score is invented.

Subject and education-level suggestions derive from currently authorised room metadata in the selected section. They do not reveal inaccessible private rooms or unavailable tutor owners. Suggestions are bounded, deduplicated and normalised; manual entry supports values beyond the suggestion bound without introducing another subject catalogue. Missing metadata supplies no suggestion.

**Spaces available** means an active, unexpired eligible room below its active membership capacity; approval-required rooms still require future authorised approval. **Full** means active and at capacity. **Locked** follows the stored locked status and existing access policy. Full capacity never removes an existing member's permitted access. These counts describe memberships, not connected users.

Applied filters are visible and individually removable. Removing one retains the others. **Clear all** removes search, filters and explicit sorting while retaining the current section. Search/filter/sort submission resets pagination; section changes clear incompatible criteria and pagination. Refresh, browser Back/Forward, room details and the return link preserve supported URL state. Invalid/duplicate parameters and obsolete cursors have safe restart controls; user-supplied external return URLs are unsupported.

Cursors retain authenticated encryption and now bind all normalised search/filter/sort criteria, excluding the cursor itself. Both anchor and results are currently authorised. A renamed, suspended, archived, newly private or otherwise unavailable anchor requires restarting the current filtered results. Search, filters, suggestions, pagination and no-results states all apply the same eligibility, safeguarding, membership restriction and bilateral owner-block boundaries.

The page reports a bounded result summary rather than an expensive unfiltered total. A search with no matches receives a distinct no-results state and working clear action. Searching and viewing results never join rooms, alter membership/read cursors or send notifications.

Use the same six chat validation commands listed above; browser coverage extends `npm run chat:test:directory`. Its execution evidence, representative screenshots, query-plan findings and limitations are in the [TS-CHAT-005 handover](ts-chat-005-handover.md). Membership actions are added separately below.

## Joining, leaving and rejoining (TS-CHAT-006)

Eligible non-members see **Join room** on active public Community/Tutor cards and authorised details when capacity permits. The authenticated POST uses the original displayed action token. Submission disables duplicate clicks and announces confirmed success or failure. A successful join refreshes current membership counts/results without navigating away from a card, preserves search/filter/sort state and makes the room available in My Rooms. A Not joined filter naturally removes the newly joined room.

Full rooms do not accept new members, locked rooms retain read-only access, and approval-required rooms explain approval without a nonfunctional request button. Private rooms remain concealed from non-members and cannot be joined directly. Tutor owners retain compulsory membership and **Manage room**, with no Leave action. Joining grants no new private messaging authority.

Active non-owner members can choose **Leave room** in details and review an accessible confirmation. It explains loss of access and fresh history on any future rejoin, possible invitation/approval requirements for private or approval-required rooms, and loss of moderator permissions where applicable. Cancel changes nothing. Confirmed departure stores LEFT rather than deleting membership, clears protected room UI/portals before returning to the directory, and preserves all supported search criteria. Invalidated cursors restart the first page of the same filtered results.

Ordinary reading permission is not a new prerequisite for departure. Where canonical policy still permits an active non-owner to leave after content access is lost, details offer a minimal self-only route at `/chat-rooms/[roomId]/leave`. It exposes no inaccessible room name, configuration, membership count, messages, identities or private read state. Removed, restricted or banned membership cannot be converted into voluntary LEFT, and account-level restrictions retain their existing canonical effect.

| HTTP operation | Contract |
| --- | --- |
| `POST /api/chat-rooms/[roomId]/join` | Strict JSON `{token}`; current eligible public admission, original membership fence and transactional capacity |
| `POST /api/chat-rooms/[roomId]/leave` | Strict JSON `{token}`; authenticated member's own original generation/version and canonical voluntary departure |

All mutation responses are private/no-store. Exact trusted Origin, JSON content type and an unpredictable session/action/room/state-bound encrypted token provide CSRF protection. Arbitrary user/identity/owner IDs, roles, membership statuses, generations, return URLs and extra query fields are rejected. Requests have bounded bodies/receive deadlines, a distinct durable membership budget and safe error projections. No mutation is available through GET.

Tokens retain the membership state actually displayed, including absence of a prior membership. Submission never silently obtains a newer generation and applies an old intention to it. Exact one-step completed requests return a safe idempotent result without another membership or audit; a stale leave after leave/rejoin conflicts. Room/account/owner/blocking/restriction/session authority is still checked currently. Canonical room-row locking serialises admissions with departures, status changes and capacity updates; client counts and in-memory locks are not authoritative.

A returning eligible former member of a public room reuses their existing row and starts a new membership generation. The canonical history boundary is the current next message sequence; earlier messages and messages sent while absent remain inaccessible. Read state resets to that new boundary and former moderators return as ordinary members. Historical messages, authorship, audits and restriction authority remain intact. Membership changes create no private-message notifications or delivery/read receipts.

Migration `022_chat_room_member_rate_limit.sql` adds only the independent membership rate table, revokes PUBLIC access and preserves existing tables/guards. The default budget is 20 join/leave HTTP attempts per authenticated account per 60-second window, separate from administrator, tutor-management and private messaging budgets. Apply pending migrations on the intended local connection with `npm run db:migrate` before using these routes.

Run the six existing chat checks plus `npm run chat:test:membership`. The [TS-CHAT-006 handover](ts-chat-006-handover.md) retains that ticket's validation and manual steps. TS-CHAT-007 adds the invitation/application workflows below; group messaging/history interfaces, participant lists and room notifications remain deferred.

## Room invitations and membership approval (TS-CHAT-007)

Eligible non-members can choose **Request to join** on an approval-required room, see **Request pending** and cancel their own pending request. A request grants no membership, messages, participant information or private read state. Authorised managers review bounded **Membership requests** pages in the existing tutor/administrator room details, approve eligible applicants or confirm a decline. Approval checks current authority, safeguarding, blocks, room availability and capacity before atomically establishing ordinary membership, recording the decision and auditing it. A full room leaves the request pending. Declined applications require a new explicit request after the default 24-hour server-time cooldown.

The directory's **Invitations** navigation opens `/chat-rooms/invitations`, with **Received invitations** and **My membership requests**. Its invitation count comes from the authenticated database, without realtime updates. A specific current recipient may see safe room/host metadata and accept or decline; an invitation UUID alone grants nothing. Acceptance rechecks the inviter's current invitation authority and, for approval-required rooms, current approval authority. Explicit recipient consent is required; sending an invitation creates no membership and reserves no capacity.

Managers use **Invite members** to search approved display names. Discovery is deliberately limited to currently authorised direct-messaging relationships and rechecks room/target eligibility and blocks. It is not an unrestricted account directory; no email address, contact information or authentication account ID is displayed. Where no authorised relationship exists, establish that relationship through the existing permitted workflow first. Administrator oversight does not grant unrelated direct-message discovery rights.

Invitations default to seven days. Managers can view status/history and revoke pending invitations; recipients can decline them. Revocation/expiry prevent acceptance, including expiry during admission: the final conditional update rolls the whole operation back. A decline imposes a default 24-hour reinvitation cooldown for that room/recipient. Expired pending rows are safely resolved before a new invitation, so a partial unique index needs no current-time predicate. Duration, cooldowns and bounded budgets are centralised in `invitation-config.ts` and configurable through repository options. Independent per-account, 60-second defaults are 120 reads, 20 workflow writes and 10 invitation sends; these do not consume administrator/tutor configuration or join/leave budgets.

Each action retains its original session/action/workflow version and original membership generation/version/restriction revision. Transactions lock the canonical room and revalidate current authority before decisions or responses. Cancellation cannot later be approved; an old invitation cannot be reused for a newer membership. Admission reuses the existing capacity/history infrastructure, safely reactivates only an unchanged voluntary LEFT membership and always assigns ordinary member permissions. Existing bans/removals/restrictions are never restored by this workflow. Competing pending records are resolved when admission occurs.

Migration `023_chat_room_invitations_and_requests.sql` adds durable application/invitation history and an independent workflow rate budget, constraints, indexes and narrowly scoped guards. Adverse account/profile eligibility changes resolve outstanding workflows and record a system invalidation audit, so restoring eligibility does not revive old consent. Previous migrations, memberships, history and restrictions remain intact. Apply pending migrations using `npm run db:migrate` on the intended local connection.

| HTTP operation | Contract |
| --- | --- |
| `GET /api/chat-rooms/invitations?section=invitations\|requests` | Own bounded records and current actionable count |
| `GET /api/chat-rooms/[roomId]/admissions?section=requests\|invitations` | Current authorised manager's bounded workflow history |
| `GET /api/chat-rooms/[roomId]/invitation-recipients?search=…` | Relationship-limited name search, at most ten results |
| `POST /api/chat-rooms/[roomId]/admissions/[action]` | Only `{token}`; allowlisted request/cancel/approve/decline/invite/revoke/accept actions |

Reads are private/no-store; mutations require exact trusted Origin, JSON, bounded transport and an opaque session/action/state token. No client authority or arbitrary target account identifier is accepted. Protected interfaces use existing live account/session boundaries, abort obsolete work and guard post-response effects. Decline/revoke confirmations are keyboard accessible and follow the same protected presentation fence.

Run `npm run chat:typecheck`, `npm run chat:test`, `npm run chat:test:db`, `npm run chat:test:membership`, `npm run chat:test:invitations`, `npm run lint` and `npm run build`. The [TS-CHAT-007 handover](ts-chat-007-handover.md) retains that ticket's validation and limitations. HTTP group conversations arrive in TS-CHAT-008 below; invitations add no external notification transport.

## Persistent room conversations (TS-CHAT-008)

Eligible joined members use **Open chat** on directory cards, room information and the successful-join notice to open `/chat-rooms/[roomId]/chat`. Room information remains a separate metadata page. Return links preserve validated directory search, filters, sorting and pagination. A direct chat URL independently checks current canonical body-reading authority; administrator management alone grants no message access. Existing authorised archived history remains readable through a direct chat URL without adding archived-room discovery.

The workspace has an independently scrolling chronological history, room header/count, room information, older-history controls and a multiline composer. Messages use escaped plain text, approved display names, own-message styling and browser-local UK date/time labels. Deleted senders use **Former member**. No sender account/protected identity, raw sequence, membership generation or private read position is exposed. The server batches sender lookup for each bounded page.

The initial document contains an authorised shell and opaque credentials, with no private room metadata or message bodies in Next's hydration payload. The client makes one initial protected history request. This keeps subsequently loaded room content in clearable component memory instead of retaining it in original inline scripts. Bodies and drafts are never placed in browser storage.

History defaults to the latest 50 permitted messages, with a maximum page of 100. Canonical bigint ordering and blocked-author filtering precede pagination. Opaque context and directional cursors bind the account, session, room and original membership/history/restriction fence. Before/after directions cannot be combined or exchanged. The client retains at most 200 messages in whole page blocks with opaque range checkpoints; trimming one end keeps the evicted history reachable from the other. Older history preserves the visible scroll anchor.

**Refresh messages** retrieves newer pages from the last fetched checkpoint. A successful send is rendered separately until canonical retrieval includes it; its acknowledgement never advances that checkpoint. If a peer sends 101 and the current member sends 102 after loading through 100, incremental retrieval still fetches 101. Additional newer pages remain available without gaps. Initial/latest reloads are used for explicit Jump to latest or a safe permission reset, rather than every refresh. TS-CHAT-009 adds the live subscription below while preserving this manual HTTP recovery action; there is no background message polling.

Each logical submission has one browser-generated UUID. An ambiguous/lost-response retry preserves its original UUID, body and context; changed text starts a new logical submission. Only confirmed persistence clears the submitted draft, and text entered while sending is preserved. Enter sends, Shift+Enter adds a line and IME composition does not send. Empty/oversized text is rejected using the existing 10,000-Unicode-character validator. Locked/archived rooms and posting-restricted members receive read-only information instead of an enabled composer.

Authority checks validate all retained message IDs before restoring protected presentation. An opaque visibility fingerprint detects both blocking and unblocking, including room peers with no private conversation, and triggers a safe initial-page reset when needed. Confirmed account/session/membership access loss clears messages, room metadata, drafts and queued work; obsolete responses cannot restore them. Temporary verification failures conceal/inert the workspace while retaining safe in-memory state for a current-context retry. Focus, visibility and browser-cache lifecycle checks are event driven. TS-CHAT-009 adds live cross-device invalidation below.

| HTTP operation | Contract |
| --- | --- |
| `GET /api/chat-rooms/[roomId]/messages` | `X-Chat-Context`; optional exclusive opaque `before` or `after`, bounded `limit`; chronological safe page |
| `POST /api/chat-rooms/[roomId]/messages` | `X-Chat-Context`; only `{body,clientMessageId}`; current canonical posting authority and idempotent persistence |
| `POST /api/chat-rooms/[roomId]/messages/authority` | `X-Chat-Context`; only `{ids}` for at most 200 unique retained message UUIDs; current allowed IDs and safe room permissions |
| `POST /api/chat-rooms/[roomId]/messages/reconcile` | `X-Chat-Context`; `{ids,before?,after?,limit?,visibilityKey?}`; current allowed IDs and history in one canonical transaction, with an initial-page reset when visibility changes |

All responses are private/no-store. Exact trusted Origin, JSON and session-bound context protect writes; bounded transport, strict field/query allowlists, current actor resolution and safe error projections follow existing conventions. Posting-only denial is distinguished from loss of room reading access and from an idempotency payload conflict. No HTTP read advances group/private read cursors, unread counts, receipts or notification state.

Additive migration `024_chat_room_message_rate_limit.sql` supplies only an independent durable read/send budget: default 120 reads and 30 sends per account/60 seconds, separate from membership, invitations, management and private messaging. Existing message storage, guards, migrations and private notification infrastructure remain unchanged. Apply pending migrations with `npm run db:migrate` before starting the intended local application. See the [TS-CHAT-008 handover](ts-chat-008-handover.md) for actual validation, three-account manual instructions and TS-CHAT-009 integration limits.

## Live room delivery (TS-CHAT-009)

The same authenticated per-tab realtime connection subscribes to one currently viewed room. HTTP remains the only send/history transport for bodies. Migration 025 publishes minimal room message/access signals through the existing PostgreSQL listener only after commit, with no per-recipient record. The realtime service verifies current canonical reading authority before subscription and every change delivery; expiry, session/account/owner changes and membership restrictions remove or revalidate local subscriptions. Blocked-only author activity produces no message hint for that viewer. Read-only locking and moderator demotion preserve permitted history.

Subscription acknowledgement and reconnection trigger incremental catch-up, including PostgreSQL listener recovery. Stable message IDs, opaque HTTP checkpoints and a bounded 100ms burst coalescer preserve authoritative ordering without one retrieval per signal. TS-CHAT-009A spaces automatic starts by at least 2.1 seconds and combines permission checks with paging in one protected request. A real `Retry-After` pauses requests and schedules catch-up; policy invalidation conceals immediately and confirmed access loss cancels recovery. Incoming changes retain drafts, keyboard focus and older scroll anchors; Jump to latest remains available. Connection feedback is unobtrusive and safe HTTP sending/refresh continues during realtime outages. No additional socket, browser polling, presence, unread badge or receipt is introduced.

Send acknowledgements finish independently of history retrieval. Confirmed validation/rate/posting rejections retain editable text; only uncertain persistence retains an original UUID/body retry reminder. **Dismiss reminder** removes that local reminder and never deletes a saved message. Send cooldown expiry enables an explicit user action and never sends automatically. See the [TS-CHAT-009A handover](ts-chat-009a-handover.md) for recovery limits, verified results and review guidance.

Exact database-managed admission timestamps extend opaque HTTP read fences so role-only mutation generations do not discard readable history. Leave/rejoin still invalidates original contexts, including an empty room whose history boundary did not change. Current posting policy is always rechecked. Public canonical membership mutation/idempotency rules remain unchanged.

See the [realtime guide](realtime.md#live-group-conversations-ts-chat-009) for event contracts and precise restricted-role grants, and [TS-CHAT-009 handover](ts-chat-009-handover.md) for current validation, measurements and three-account instructions. Run `npm run chat:test:live` only with the documented isolated fixture variables.

## Architecture and identity

`getChatRoomService(headers)` is the server-only entry point. It uses the existing Better Auth session resolver, opaque messaging actor and singleton authentication pool. The repository rechecks the current session, account, profile, owner and membership within each transaction; caller-provided roles, owner IDs, verification and safeguarding flags are rejected. Pure types/policies stay independently testable, as in private messaging.

Relevant internal membership operations are:

| Operation | Contract |
| --- | --- |
| `getMembership` / `listMembers` | Existing own-state/participant projections; blocked peers remain concealed and another member's private read state is excluded |
| `getMembershipForDeparture` | Authenticated active nonowner's own six-field departure state, checked by the dedicated leave policy even after ordinary body access is lost; accepts only `roomId` |
| `getMembershipForManagement` | Explicit current room moderation authority; exactly six fields for a known target, selected by `roomId` and exactly one of `userId` or protected `identityId` |
| `getMembershipRestrictions` | Retained authority layers for an authorised room moderator/manager |
| `changeMembership` / `clearMembershipRestriction` / `removeDeletedMember` | Current authorization and mutation-specific authority, eligibility, generation/version and integrity checks; metadata access does not grant mutation permission |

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
    chat_room_member ||--o{ chat_room_restriction : "independent authority layers"
    messaging_identity ||--o{ chat_room_restriction : "protected imposing or clearing actor"
    chat_room_member ||--o{ chat_room_message : "composite sender membership"
    chat_room ||--o{ chat_room_message : "one persisted copy"
    chat_room ||--o{ chat_room_audit_event : history
    messaging_identity ||--o{ chat_room_audit_event : "actor or target"
```

Migration `017_chat_room_foundations.sql` adds four tables. Additive migration `018_chat_room_permission_corrections.sql` adds `chat_room_restriction`, a membership restriction revision and corrected guards. Migration `019_chat_room_administrator_requests.sql` adds `chat_room_admin_create_request` and `chat_room_admin_rate_limit` for durable creation deduplication and administrator-only HTTP budgets. Migration `020_chat_room_tutor_requests.sql` adds separate `chat_room_tutor_create_request` and `chat_room_tutor_rate_limit` tables. Migrations 017–019 are preserved. Chat reuses `messaging_identity`; it does not duplicate authentication or personal profiles, change registration defaults or broaden private messaging rights.

## Administrator management (TS-CHAT-002)

Currently authorised administrators enter through **Dashboard → Administration → Manage chat rooms**. Ordinary student, tutor and parent/guardian accounts receive no administrator link or protected room data. Each page calls `requireChatRoomAdministrator`; the HTTP boundary uses `getChatRoomAdministratorService`, which reuses `getChatRoomService` and the existing Better Auth integration with cookie-cache bypass. Every administrator repository operation independently rechecks the live account, session, role and suspension state. A verified tutor or a previously opened tab supplies no administrator authority.

| Page | Purpose |
| --- | --- |
| `/admin/chat-rooms` | Overall PostgreSQL statistics, explicit search, filters, sorting and bounded room results |
| `/admin/chat-rooms/new` | Create a platform-owned draft or explicitly publish a new platform room |
| `/admin/chat-rooms/[roomId]` | Configuration, ownership eligibility, membership totals, lifecycle controls and audit history |
| `/admin/chat-rooms/[roomId]/edit` | Versioned configuration editing with retained validation input |

The administrator HTTP routes are `GET/POST /api/admin/chat-rooms`, `GET/PATCH /api/admin/chat-rooms/[roomId]`, `POST /api/admin/chat-rooms/[roomId]/status`, and `GET /api/admin/chat-rooms/[roomId]/audit`. The `/api/admin/chat-rooms/authority` check revalidates the rendered session. Mutations require the trusted browser origin, JSON, a current session-bound administration scope, strict allowlisted fields, bounded request sizes and a separate durable write budget. Responses are private and noncached. The scope binds a retained form to its original user/session; current database authority remains mandatory independently of that scope.

`createChatRoomAdminRepository` supplies safe metadata projections for all stored statuses, including private rooms and unavailable tutor owners. Its list does not reuse ordinary discovery. Search covers room name, subject, education level and appropriate tutor display name; ownership, status, visibility, audience and effective availability filters run on the server. Allowlisted sorts use deterministic timestamp/name and UUID keysets. Name ordering uses PostgreSQL `C` collation and is case-sensitive. Pages default to and never exceed 25 rooms. Cursors bind the search/filter/sort dataset and retain timestamp precision; changed datasets discard obsolete cursors. Statistics use one overall aggregate, independent of filters. Active status totals describe stored status, while each result separately explains effective availability. Counts describe active memberships, not online users.

Platform ownership and creator attribution are assigned by the server. Creation uses the same canonical transaction as the underlying domain. A durable UUID is scoped to the authenticated creator and compared against the normalised payload: identical retries return the same room without another creation audit; changed payloads conflict. Identical names remain permitted. An authorised retry after its original expiry has elapsed returns that existing expired room and does not reactivate it. A new request with a past expiry is rejected. The PostgreSQL regression waits for the actual database clock to pass an original expiry three seconds after creation; three seconds is a test interval, not a product minimum or restoration grace period.

Configuration edits accept only supported metadata. Ownership, creator, creation time, message allocation and membership/history records remain immutable. Edits and lifecycle requests carry the expected room version; stale requests conflict without overwriting newer changes. Capacity reductions count current active memberships while holding the same room update lock used by joins. A rejected reduction writes neither configuration nor audit. Unchanged configuration and same-state lifecycle requests add no duplicate audit event. Significant visibility, audience, posting, capacity or expiry changes require explicit confirmation.

Administrators may oversee and correct permitted tutor-room configuration without transferring ownership, bypassing tutor verification or enrolling themselves. Returning a room to Active or Locked, including restoring a suspension, rechecks expiry, current tutor-owner eligibility and supported audiences in the canonical state machine. Unsupported supervised audiences are rejected by administrator forms and mutations. Room restoration preserves independent member restrictions and history. Management and audit DTOs exclude bodies, message allocation, protected owner/creator/actor identifiers, personal read positions, account credentials and private email addresses. The interface provides safe display names and aggregated membership totals; message inspection and full membership moderation remain deferred.

To initialise community rooms manually, create General Chat, Mathematics, Science, English, Exam Preparation and Tutors' Lounge as drafts, review rules and eligibility settings, then publish individually. Recommended initial visibility is public, with eligible-adult audiences except Tutors' Lounge, which requires verified adult tutors. See the [six-room instructions](chat-room-administration.md#database-and-local-setup). Neither migration 019 nor application startup creates production rooms or grants memberships. This ticket adds no dependencies, notification processing or infrastructure services.

## Tutor management (TS-CHAT-003)

Current authenticated tutors need confirmed adult age, verified tutor status, enabled messaging and no applicable account ban/restriction. Tutor role alone is insufficient; incomplete profiles fail closed. The dashboard shows **My Teaching Rooms**, **Manage my rooms** and creation only when eligible. An unverified tutor receives explanatory information, with no invented verification workflow. Students, parents/guardians and administrators gain no tutor-management authority.

| Page | Purpose |
| --- | --- |
| `/tutor/chat-rooms` | Owned-room statistics, explicit search/status/visibility/sort and at most 20 results |
| `/tutor/chat-rooms/new` | Private draft by default or deliberately confirmed publication |
| `/tutor/chat-rooms/[roomId]` | Owned configuration, aggregate membership availability and lifecycle, or a safe suspended summary |
| `/tutor/chat-rooms/[roomId]/edit` | Current eligible owner's versioned configuration editing |

`requireChatRoomTutor` protects every server page; the render bootstrap is memoized only within its React request. `getChatRoomTutorService` and `createTutorRoomRepository` independently recheck current session, eligibility and the protected owner for each operation. Management never reuses ordinary discovery or trusts an owner selector from the client. Foreign-tutor, missing and platform identifiers have the same concealed response, even if the current tutor has ordinary membership in that room.

HTTP operations are `GET/POST /api/tutor/chat-rooms`, `GET /api/tutor/chat-rooms/authority`, `GET/PATCH /api/tutor/chat-rooms/[roomId]` and `POST /api/tutor/chat-rooms/[roomId]/status`. A known-room authority check returns only current permission/scope and manageable/suspended kind. Mutations require `X-Chat-Tutor-Scope`, trusted origin, UTF-8 JSON bounded to 64 KiB and a five-second receive deadline, strict fields and current authorization. Scope HMAC domains differ from administration. Shared transport/form/session presentation code supplies no role or ownership authority. Responses are private and noncached; protected configuration is not saved in persistent browser storage.

Search matches owned names, subject and education level; suspended rooms match only their permitted name. Five allowlisted sorts use deterministic `C` collation/UUID keysets, retaining authoritative timestamp precision. Owner-hashed, query-bound cursors carry an anchor-position revision; obsolete anchors are rejected safely rather than exposing hidden fields. A changed filter/sort dataset discards its old cursor. Visibility filters exclude suspended summaries. Statistics cover the entire owned dataset independent of filters: lifecycle totals use stored status, while active membership totals include owners and exclude suspended rooms. Membership counts are part of the bounded list query rather than per-card database round trips. No message body, private read position or administrator-only audit data is returned.

Private visibility and draft saving are defaults. Explicit publication preserves the chosen visibility. Creation uses canonical transactional helpers to commit the room, authenticated protected owner/creator, one compulsory active owner membership, creation request and audits. The owner consumes one slot, including in drafts. Tutor capacity defaults to 30, is at most 100 and cannot fall below active memberships. All canonical tutor posting policies, including owner-only announcements, are supported. Unsupported supervised audiences and arbitrary ownership/verification/account/moderation fields are rejected.

The tutor request UUID is scoped to the authenticated tutor and compared with normalized configuration. Identical currently authorized retries return the existing current safe result without another room, owner membership or logical audit; changed reuse conflicts. Replays are separate from administrator requests and other tutors. A past-expiry retry can return its existing expired room, while a new expired request is rejected. Current eligibility checks precede replay, and a now-suspended result is reduced to the safe summary. Durable tutor budgets default to 60 reads and 10 writes per account per 60 seconds, independent of administrator/private messaging budgets; `429` reports its actual Retry-After deadline.

Configuration and lifecycle mutations carry the observed version; stale edits fail without overwriting newer administrator/tutor changes and preserve unsaved values where safe. Capacity checks serialize with admissions under the canonical room lock. UTC inputs support seconds/milliseconds, while an untouched existing expiry preserves its exact canonical fractional timestamp rather than round-tripping through a JavaScript date. Broader visibility/posting, audience changes, capacity reductions and near-term expiry require consequence confirmation.

An eligible owner may publish/archive a draft, lock/archive active rooms, unlock/archive locked rooms and restore archived rooms to active when current policy permits. Canonical ordinary locking has no administrator provenance layer. Administrator **suspension** is distinct: the owner cannot edit or transition the room. A separate safe projection, without weakening `canManageRoom`, contains exactly `kind,id,name,status,availability`; it exposes no version, configuration, membership count, actions or administrative details. Cross-tab sign-out, account changes, eligibility loss and suspension conceal retained protected forms; a fresh blank form after authoritative account revalidation is a new session's form.

TS-CHAT-006/007 add member joining/departure, invitations and approval delivery as described above. Broader member-management screens, live group messaging and video lessons remain future tickets. Ownership never grants unrelated direct-message rights. No external service, provider or notification worker is added.

## Ownership and account lifecycle

`chat_room.ownershipType` is `platform` or `tutor`. Platform rooms have no owner identity and remain valid after the original administrator's account deletion. Tutor rooms have one immutable `ownerIdentityId`. `createdByIdentityId` is a separate protected attribution. Neither membership role nor client input transfers ownership.

The tutor owner has an active ordinary membership and consumes one capacity slot. There is no competing `owner` membership role. Creation and that membership commit atomically; a deferred constraint rejects an orphan tutor room. Owner membership cannot be removed, deleted or left in this foundation, including after archiving. An explicit transfer/closure workflow belongs to TS-CHAT-016.

Current owner eligibility is checked on every ordinary operation. A deleted account, active ban, role change, unknown/under-18 age, revoked tutor verification or restricted messaging makes the room unavailable immediately through authoritative queries. No scheduled fan-out update of every owned room is needed. Stored room status is preserved; effective availability also depends on the current owner. Administrators can inspect configuration, suspend/archive and prepare recovery metadata without acquiring message-body access or silently transferring ownership.

Account deletion unlinks the existing protected identity through its established `ON DELETE SET NULL` lifecycle. Chat owner/creator/sender/audit references remain attached to that protected UUID; history is retained. `removeDeletedMember` lets an authorised manager remove a detached ordinary membership with current generation/version checks, freeing its capacity slot without deleting authorship. It cannot remove the tutor owner or reactivate/promote a deleted account.

## Visibility, audiences and safeguarding

| Visibility | Discovery | Admission | Message history |
| --- | --- | --- | --- |
| `public` | Eligible authenticated accounts | Explicit eligible self-join | Current active membership required |
| `approval_required` | Eligible authenticated accounts | Explicit member request plus current manager approval, or authorised invitation plus recipient acceptance | Pending requests confer no access |
| `private` | Concealed from ordinary discovery | Authorised invitation plus explicit recipient acceptance | Only the intended current invitation recipient sees safe invitation metadata; ordinary non-members receive the same unavailable result as a missing room |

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
| Active platform administrator | Platform rooms | Metadata management, suspension/recovery and audit through the administrator interface | No automatic body access; ordinary admin participation remains denied |

Moderators cannot transfer ownership, create platform rooms, edit another room, grant administrators, promote moderators, change an owner/other moderator or override suspension. The initial administrator content-inspection path is deliberately absent; a future explicit, audited safeguarding pathway is required. Internal denial reasons remain separate from generic public-safe errors.

The canonical current moderation hierarchy is `platform_admin` > `room_owner` > `room_moderator` > `room_member`. Authority comes from current server-resolved account, ownership and membership state. Historical restriction authority is persisted separately and never recalculated from the imposing account's present role. Demotion or account deletion does not downgrade an existing administrator restriction.

| Actor | Permitted membership oversight | Restriction ceiling |
| --- | --- | --- |
| Ordinary member | Dedicated voluntary departure for itself | Cannot impose, clear or replace restrictions |
| Room moderator | Ordinary members in its currently authorised room | Cannot act against the owner/another moderator or override owner/platform layers |
| Tutor owner | Ordinary members and moderator assignments in its eligible room | Can reverse moderator/owner layers, never a platform layer |
| Platform administrator | Authorised platform oversight | Can reverse any authority layer; last-layer restoration still requires current target eligibility, active room and capacity |

`chat_room_restriction` retains at most one row per `(roomId,identityId,authority)`. Each layer stores its restriction status, protected imposing identity, database timestamp, source, active/cleared state, protected clearing identity and optimistic version. Clearing retains the row. A later imposition reuses that authority row with a newer version; append-only audit retains the earlier actions. The authority key cannot be rewritten. Canonical provenance requires an imposing protected identity, including after its account is deleted.

Independent layers remain effective until explicitly cleared. Effective membership severity is `banned` > `restricted` > `removed`; this is independent from authority rank. For example, a moderator ban plus an administrator removal remains effectively banned. Clearing the administrator layer leaves the moderator ban. All membership management must respect the highest active authority; lower actors cannot replace a higher restriction with a weaker status, a role change or a new membership.

`clearMembershipRestriction` names exactly one authority layer and requires its expected restriction version plus the current membership generation/version. Other layers survive. For compatibility, `changeMembership(..., membershipStatus: "active")` clears exactly one active layer when authorised; multiple active layers require an explicit clear and cannot be silently discarded. Reducing a layer's severity requires an explicit clear followed by a separately authorised imposition. The last clear restores a fresh ordinary membership only after current age, messaging, tutor/guardian audience eligibility, owner/block availability, lifecycle and capacity checks. Neither administrator authority nor a guardian link bypasses these checks.

## Room and membership lifecycle

| Room state | Ordinary discovery/admission | Read | Send |
| --- | --- | --- | --- |
| `draft` | Management only; compulsory owner membership only | Denied | Denied |
| `active` | Subject to visibility/audience/current eligibility | Active members | Subject to posting mode |
| `locked` | Discoverable when `public` or `approval_required`; new joins denied | Existing eligible active members | Denied |
| `archived` | No ordinary discovery or joins | Existing eligible active members | Denied |
| `suspended` | Administrative metadata only | Denied | Denied |

Allowed transitions are draft → active/archived/suspended; active → locked/archived/suspended; locked → active/archived/suspended; archived → active/suspended; suspended → draft/active/locked. Restore a suspended room to a permitted state before archiving. Suspension and leaving suspension require administrators. Transitions into active or locked recheck expiry, current tutor-owner eligibility and supported audiences. The TS-CHAT-002 correction applies those checks to locked restoration as well as active publication/restoration; it does not introduce another lifecycle graph. Repeating the same status is an idempotent no-op. Expiry denies ordinary admission/content; it does not erase history.

Membership roles are `member` and `moderator`; statuses are `active`, `left`, `removed`, `restricted`, `banned`. One `(roomId,identityId)` row survives the entire lifecycle. Access/role transitions increment its generation and optimistic version. Every restriction-layer change additionally advances the database-managed `restrictionRevision` and membership generation/version, even when overlapping restrictions leave the same effective status. Existing memberships cannot be silently recreated by `addMember`.

| Transition | Required operation and checks |
| --- | --- |
| `active` → `left` | Only the affected member's `leaveRoom`, with current generation/version; the compulsory tutor owner cannot leave |
| `left` → `active` | Eligible explicit public self-rejoin with expected generation, or authorised admission; fresh history boundary |
| Any ordinary membership → `removed`/`restricted`/`banned` | Authorised durable restriction layer, respecting the existing highest authority |
| Restricted state → another restricted state | Layer changes preserve independent restrictions and cannot weaken a higher authority |
| Restricted state → `active` | Authorised last-layer clear plus current eligibility, lifecycle and capacity; fresh generation/history boundary |
| Any state → another member's `left` | Denied for moderator, owner and administrator alike |

The generic membership mutation rejects `left`, even for self. `LEFT` denotes voluntary departure and cannot represent removal, banning or a route around rejoin restrictions. Only a currently active qualifying member/moderator can use the dedicated leave operation. An owner cannot leave its compulsory membership; an already restricted member cannot convert the restriction into voluntary departure. Leaving can remain available after ordinary owner/block/expiry access loss, subject to current authentication and membership checks.

Rejoining resets the role to `member`, creates a new history boundary at the room's next message sequence and resets the read cursor to boundary minus one. Prior moderator privileges do not silently return. An authorised later promotion is a separate audited change. A removed/banned user's cached object cannot authorize subsequent reads or sends.

## Messages, history and private read state

One `chat_room_message` row stores each original room message. The composite foreign key retains sender membership integrity. A database trigger serializes allocation on the relevant room row; callers cannot supply the sequence and no `MAX()+1` or timestamp ordering is used. Canonical numeric bigint ordering is qualified in history SQL to avoid a text-cast output alias sorting `10` before `2`.

Message identity, sender, membership generation, body, sequence and creation time are immutable. Sender-scoped client UUID uniqueness is global across rooms. Canonical retries return the same currently authorised message only when room, body and membership generation match. Changed requests or a replay across an old membership boundary conflict without disclosing old bodies. An aborted insert rolls back its sequence allocation.

Messages use existing meaningful plain-text/10,000-code-point validation. Config text is trimmed and bounded; syntactic HTML tags are rejected without rejecting mathematical comparisons. No HTML is trusted. The administrator interface renders configuration as escaped text; a future participant interface must preserve the same rule for message bodies.

Read state is integrated into `chat_room_member`, giving one current cursor per membership rather than one receipt/notification row per recipient per message. Cursors advance monotonically, cannot target a missing/future visible message and cannot cross the membership history boundary. Concurrent stale read updates retain the furthest current position. Management/member-list projections exclude another member's read cursor and history boundary.

History excludes message authors blocked with the reader in either direction, using protected identities and SQL filtering **before** `LIMIT`. The query combines the room/sequence index, current history boundary and forward/backward numeric keysets; it does not fetch an entire history into application memory. Consecutive hidden messages do not consume the visible page limit. Cursors come from returned visible messages, so the reader can continue beyond a hidden gap without permanently empty intermediate pages. Stored bodies, original authorship and sequence values remain unchanged.

`advanceRead` rejects a currently hidden author sequence with `INVALID_INPUT`, including a hidden sequence behind the current cursor. A later visible message can advance the cursor across hidden gaps. Boundary-minus-one remains the private initial sentinel. Blocking does not rewind an existing monotone cursor or change the membership boundary; unblocking restores only content permitted by the current membership, safeguarding and history boundary. Idempotent sends recheck current participation before returning the sender's own original body.

Unread work is deferred to TS-CHAT-012. A future count must consider the current history boundary, bilateral blocked authors, sender-owned messages and any future moderation visibility. It must count currently visible eligible messages rather than subtract sequence numbers: hidden messages create gaps and a cursor may already lie beyond messages hidden later. No unread badge, group delivery/read receipts or per-member notification fan-out is introduced.

## Blocking and transaction safety

Individual blocks do not determine whole-room availability. The original TS-CHAT-001 owner-wide conflict check was a defect: a former ordinary member could block the tutor and deny unrelated members. The corrected policy separates individual relationships from room-wide tutor eligibility and platform suspension.

| Relationship | Affected member | Unrelated members and owner management |
| --- | --- | --- |
| Active member blocks tutor owner, or owner blocks active member | That member cannot discover/join/read/send in the tutor's room while the block exists | Other eligible members retain access; owner retains legitimate management |
| Former member blocks tutor owner, or owner blocks former member | No stale membership rights; blocked historical authors remain filtered | Room remains available/discoverable to unrelated eligible users; management remains available |
| Two ordinary members block one another | Both may otherwise participate, but neither receives the other's blocked message bodies or inappropriate participant projections | Third members remain unaffected |
| Tutor verification/account eligibility is lost | All ordinary access depends on the current eligible owner | Existing room-wide owner restriction remains |
| Administrator suspends room | Ordinary room access is denied | Only authorised administrative metadata recovery remains |

The participation check compares only the requesting actor with the tutor owner. Peer blocks filter historical authors in both directions, including authors who later leave. Manager member listings filter blocked peers before their page limit; a manager querying a blocked peer through `getMembership` receives generic unavailability. Authorised management does not return blocked content. Unblocking is not membership restoration, does not bypass another restriction layer and does not restore earlier membership generations. Existing private/direct blocking semantics remain unchanged.

The explicit `getMembershipForManagement` exception lets a currently authorised room owner/moderator or platform administrator refresh a known blocked member's exact CAS state without undoing author filtering. It returns only `roomId`, `identityId`, `membershipRole`, `membershipStatus`, `membershipGeneration` and `version`. It accepts exactly one target selector; the protected-identity selector also supports detached-account capacity management. Authorization precedes existence/metadata reads, and unavailable/wrong-room targets remain generic. No message body, profile/name/email, join/leave/history boundary or private read cursor is returned. This is a privileged management projection, not ordinary participant discovery. It does not permit lower-authority restriction changes, moderator escalation, automatic body access or restoration of an ineligible participant; every mutation still applies its own current checks.

The separate `getMembershipForDeparture` operation returns those same six fields only for the authenticated caller's own active, nonowner membership. It accepts only `roomId` and checks the dedicated leave policy, so a fresh session can obtain its current departure fence after an owner block, expiry or other loss of ordinary body access. It cannot select a peer, expose private read state, let an owner leave or convert an imposed restriction into voluntary departure. `leaveRoom` independently rechecks current authentication, membership and CAS values when the departure is committed.

Checks use existing forward/reverse block indexes and protected identities. They do not compare all participant pairs or issue a query per room participant. The canonical private block/unblock operations retain exclusive locks on the two affected protected identities; chat retains compatible shared locks on the current actor and relevant owner/target identities. A block/unblock that acquires its locks first is observed by later waiting room activity after commit. An already authorised operation retains its locks through commit/rollback, and the conflicting canonical block waits. Discovery additionally evaluates current room visibility/owner state in its SQL snapshot. Ordinary block actions acquire no global room lock.

Arbitrary privileged SQL that writes blocks without the canonical identity-lock protocol is an operator-maintenance boundary, not a supported authenticated mutation path. Such maintenance must use the canonical operation or quiesce affected activity. No new trigger changes private block behaviour, and no row-level-security claim is made. Future realtime delivery, previews, search and participant projections must apply the same current bilateral author filter before returning content; a room subscription alone must not authorise delivery. This ticket adds no such public delivery path.

Transactions use the existing opaque session identity and bounded local statement/lock/idle timeouts. The common order is sorted current account rows, sorted existing profile rows, sorted protected identities, actor session, room and membership. Participation eligibility fails closed for missing profile rows rather than gaining authority from an unlocked later insertion; administrator metadata authority is independent of participant eligibility. Room ownership cannot change between the initial link lookup and the locked room read. Room-scoped detail/history/member/audit listings use shared room locks; overview statistics and administrator room lists use set-based SQL snapshots without locking every room. Cursor advancement takes a shared room lock followed by the caller's membership row for update. Joins, member changes, sends and configuration mutations serialize on the relevant room row. No provider/network request runs inside these transactions.

| Operation | Current lock strategy after measured correction |
| --- | --- |
| Current account/profile/identity validation | Sorted `FOR SHARE` rows for actor and applicable owner/target |
| Session validation | `FOR SHARE`, checked again before commit |
| Discovery | Actor validation locks and one current SQL visibility snapshot; no per-room lock loop |
| Administrator overview/statistics | Current administrator validation locks and bounded/set-based metadata queries; no per-room lock loop |
| Details/history/member/read-state/audit listings | Room `FOR SHARE`; room stability fences canonical member/restriction mutations |
| Read-cursor advancement | Room `FOR SHARE`, then own membership `FOR UPDATE` before observing the current cursor |
| Join/leave/moderation/configuration/status/send | Room `FOR UPDATE`; relevant row updates then take their normal row locks |
| Message trigger | Room `FOR UPDATE`, current sender membership `FOR SHARE`, atomic room sequence update |
| Membership/restriction triggers | Exact cursor-only membership updates use room `FOR SHARE`; inserts, rejoin, role/status/revision changes and restrictions use room `FOR UPDATE` |
| Canonical block/unblock | Affected protected identities `FOR UPDATE`; no chat-room lock |

Migration 018 identifies a pure cursor update by comparing all non-cursor membership fields with their previous values; a caller flag or GUC cannot select the trigger's lock class. The canonical cursor operation locks the room before its own membership row, so two requests for one member reload the latest cursor and different members can progress concurrently. Five real PostgreSQL race cases verify independent progress, same-member monotonicity, suspension, membership revocation and owner-verification ordering. Direct SQL lock tests verify that mixed role/revision changes retain exclusive locking. Shared cursor readers can still delay exclusive room writes; this is a scoped improvement rather than removal of room-writer contention.

Capacity is counted under that room lock. Defaults and TypeScript limits live in `chatRoomLimits`: tutor default 30/maximum 100, platform default 500/maximum 10,000. The SQL bounds deliberately mirror these hard ceilings. Change both policy and additive database constraints in a future reviewed migration when changing production policy. The owner occupies one slot. The database independently guards competing inserts; an unlocked count followed by a separate insert is never used.

Expected room versions guard configuration/status changes. Membership generations and versions guard removal, restoration and stale content actions. Authorization occurs **before** checking another member's expected version, so an unauthorised private-room lookup cannot infer current membership state from a conflict result. Canonical errors conceal missing and inaccessible rooms consistently. Deadlock/serialization retries are bounded; expired/revoked sessions are rechecked before commit.

## Audit and database privileges

Administrative changes append room/member events in the same transaction. Restriction changes add `restriction_imposed`, `restriction_strengthened`, `restriction_cleared` and, on final restoration, `membership_restored`. Initial moderator admission records its actual role and `moderator_assigned`, with no invented previous role. Explicit changes and mandatory role resets during rejoin/restoration record `member_role_changed` and `moderator_assigned`/`moderator_removed`. `voluntary_departure` is the single departure event, attributed to that same member. Audit actors/targets are protected UUIDs with database timestamps and enum-only status, role, authority and source metadata. Restriction events record previous/new effective status, the action's authority layer and previous/new highest authority where present. No body, address, token, full account record or arbitrary request JSON is stored. Failed audit insertion rolls back the layer and membership mutation.

Tutor-room creation also records its owner's compulsory membership; platform creation does not add a membership. Audit rows and original messages reject ordinary updates/deletes; membership and restriction rows cannot be hard-deleted. The sole nullable audit actor represents the migration's `membership_integrity_corrected` event with source `draft_integrity`; it never fabricates a human actor. Normal canonical actions require a protected actor. Retention/deletion of this history requires a separately approved maintenance policy rather than automatic chat cleanup.

All new tables/functions revoke PUBLIC privileges. Functions are invokers with a controlled `pg_catalog` search path and trusted-schema qualification; no SECURITY DEFINER is introduced. The migration does not create/grant a realtime, email or push role. Browsers receive no database access. Existing private-message grants are not broadened.

The chat-domain statement set needs current account/profile/identity/session/block metadata, identity creation, room/member writes, message/audit INSERT and permitted SELECT. Chat statements do not need account email, session token, authentication password or private-message body SELECT. This narrow grant model is **not the complete grant set for the shared Better Auth web process**: that principal still needs its existing authentication/private-messaging permissions in addition to the reviewed chat grants. Do not replace working authentication grants with chat-only grants. Message/audit UPDATE/DELETE/TRUNCATE are not normal chat writer operations. PostgreSQL row-level `FOR SHARE` locks additionally require UPDATE privilege on at least one safe column of each locked relation; a SELECT-only grant is insufficient. The positive least-privilege integration test records the exact working chat-only column grants and verifies denied sensitive reads/history rewrites. Actual production role assignment remains an operator action.

Migration 018's membership guard reads restriction state, so the reviewed writer additionally needs restriction `SELECT`. Canonical moderation needs restriction `INSERT`/specific column `UPDATE`, member `restrictionRevision` update for trigger synchronization, and execution of the two new invoker trigger helpers. It needs no restriction `DELETE`, message/audit rewrite or new realtime/notification grant. The restricted-writer integration test is the executable grant example; do not broaden an existing principal indiscriminately.

Migration 019 adds two tables, revokes their PUBLIC privileges and adds no function or realtime/notification grant. A separately restricted web writer additionally needs safe account `name` SELECT for owner/creator/audit display, creation-request SELECT/INSERT, and administrator-rate-table SELECT/INSERT plus UPDATE of `windowExpiresAt` and `requestCount`. These supplement the existing reviewed account/session/room/member/audit statement permissions; they do not replace Better Auth's own permissions. Administrator HTTP budgets default to 120 reads and 30 writes per account per 60-second window and are independent of private messaging budgets. Creation-request payloads contain only validated room configuration and remain durable for retry comparison. No production role is automatically created or broadened.

Migration 020 follows the same restricted-table pattern for tutor-only creation requests and rate state, without adding a function, rewriting earlier migrations or granting realtime/notification access. A reviewed tutor writer needs its request SELECT/INSERT and rate SELECT/INSERT plus `windowExpiresAt`/`requestCount` UPDATE in addition to canonical room/member/audit permissions. These application statement grants do not establish an end-user database role or replace Better Auth grants. Tutor/admin request payloads and budgets are separate, and neither surface accepts client authority fields.

These are application authorization boundaries over a trusted database principal, not PostgreSQL per-user RLS. A database owner/superuser remains privileged maintenance authority. New realtime subscriptions and notification lanes must receive their own future review rather than inheriting broad chat grants now.

## Indexes and performance evidence

Indexes cover active/locked discoverable rooms by audience/ID, tutor-owned rooms by owner/ID, account membership lookup, current room membership/counts/pagination, numeric recent/history message keysets, sender/client idempotency and chronological audit keysets. Migration 018 adds an active restriction index covering authority/status per membership. Membership itself stores the one private read cursor. There is no offset pagination, full-history application load, per-room connection or per-member message copy. Filtering may examine additional indexed history rows to fill a visible page across a long blocked-author gap; bounded statement/lock timeouts remain in force. Dense blocked histories require measured evidence rather than a claim based on index presence.

The [TS-RT-014 results](realtime/performance-results.md) showed that private-messaging target capacity was not met and that hot-recipient exclusive locks produced large queues. Chat therefore avoids a permanent exclusive owner-identity lock on every room action and does not reuse the private per-recipient journal/outbox for each group message. This is a design decision, not a claim that group realtime capacity has been demonstrated.

`npm run chat:benchmark` creates only synthetic records in a nonce-owned disposable chat test schema, retains database constraints/triggers, and records bounded `EXPLAIN (ANALYZE, BUFFERS)` observations and storage. Raw parameter conditions, bodies, credentials and addresses are not public plan fields. Its report records actual counts, queried populations and cleanup. Schema/query benchmarks do not establish HTTP, Socket.IO, video or production capacity. The [handover](ts-chat-001-handover.md) contains the actual executed dataset and findings; configured 100,000-account capability alone is not evidence of supporting that registered population.

The separate administrator benchmark is `node --import tsx benchmarks/chat-room-administration.ts`. Defaults are 100 rooms, 1,000 memberships and `dist/chat-room-administration/result.json`; it uses the same guarded disposable chat database and refuses to overwrite existing evidence. Supported representative room counts are 100, 1,000 and 10,000, bounded by a 10,000-room/100,000-membership ceiling. Larger-than-default dimensions require `--high-load` and their explicit `--max-rooms`/`--max-memberships` ceilings. It measures actual administrator repository operations and captures bounded query plans with synthetic ownership/status mixes and a deeper audit history. It seeds no message bodies or notification jobs. The [TS-CHAT-002 handover](ts-chat-002-handover.md) records actual executed sizes, timings, plans and limitations; configured limits are not passing measurements or production capacity claims.

Tutor-owned measurements use `node --import tsx benchmarks/chat-room-tutor-management.ts`, defaulting to 100 rooms/1,000 memberships and `dist/chat-room-tutor-management/result.json`. Larger examples require explicit acknowledgement and ceilings, such as `--rooms 1000 --memberships 10000 --high-load --max-rooms 1000 --max-memberships 10000 --output dist/chat-room-tutor-management/1000.json`. The hard ceilings are 10,000 rooms/100,000 memberships. Zero/one/25/50-room owners at the smallest tier and zero/one/25/100-room owners at larger tiers keep the 25-room cohort identical as unrelated data grows. Measurements cover actual repository statistics/lists, filters, detail/membership, versioned updates and all five keyset sorts, plus bounded sanitized query plans and actual returned/seeded counts. Draft owners occupy their one slot; normal constraints remain enabled. No message bodies or notification jobs are seeded. Output ownership, workload/time/pool/memory safeguards prevent uncontrolled runs. Record actual execution and limits in the TS-CHAT-003 handover; these local SQL workloads do not establish HTTP, realtime, video or production capacity.

The original large-query results predate the correction and remain historical. The [corrective handover](ts-chat-001a-handover.md) records current query plans and actual before/after contention runs for 10/50/100/250/500 members, using eight workers and at most ten owned PostgreSQL backends. Both completed with correct cursors/order and no failed operations, deadlocks or timeouts. The benchmark uses finite interleaved background work rather than a sustained production arrival rate. Its recent-history checks fill ten visible rows behind a 55-row hidden-author tail; forward requests verify ordered visible results and author exclusion on the same corpus. Integration tests cover hidden-gap traversal in both directions. These local SQL observations do not certify production, HTTP or realtime capacity.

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
node --import tsx benchmarks/chat-room-administration.ts
node --import tsx benchmarks/chat-room-tutor-management.ts
```

Administrator browser verification uses `npm run chat:test:admin` against the production web build, real Better Auth sessions and the isolated PostgreSQL fixture. Follow the [browser setup and three-run instructions](chat-room-administration.md#testing-and-manual-verification), including distinct screenshot directories and owned loopback listeners. Current results, regression outcomes and reviewed screenshots are recorded only in the [TS-CHAT-002 handover](ts-chat-002-handover.md); the commands here do not imply they passed.

Tutor browser verification uses `npm run chat:test:tutor`, nineteen A–S scenarios plus their parent, with real Better Auth/PostgreSQL and per-run fictional sessions/schema/secret. Follow the [tutor browser instructions](tutor-room-management.md#browser-verification-and-troubleshooting) for `CHAT_TUTOR_BROWSER_WEB_URL`, isolated compiled realtime origin and distinct screenshots below `dist`. Retain per-account sessions and honour only actual `429` Retry-After deadlines; do not reset/raise budgets or retry stale forms automatically. Required evidence includes three consecutive complete runs, eighteen reviewed states, six widths and context-owned 720×500/density-two reflow. Current administrator/private messaging regressions must run after shared code changes; historical results do not replace them. Their current-ticket outcomes belong in the TS-CHAT-003 handover.

`npm run messaging:test:db` now serializes its existing PostgreSQL files with `--test-concurrency=1`, as chat/realtime already do for the bounded 512 MiB environment. This changes scheduling only and retains the existing assertions; final current-ticket counts/outcomes remain evidence to record after execution.

TS-CHAT-003A is a focused correction: run chat type/unit/PostgreSQL checks, lint, the production build and one relevant administrator/tutor browser suite each. Its additional scenarios cover concealed in-memory form recovery, original UUID/version retention, rejected suspended archival and initial creation audits. Unrelated performance, notification, presence and typing suites are not routinely repeated. Actual corrective results belong in its handover.

For persistent fictional development fixtures, first create an operator-owned **separate local development database** named `tutorseekers_chat_development`, with PostGIS available. Set `DATABASE_URL` explicitly to that disposable development database for the existing migration command; do not repoint or reset a normal database. Privately provide `CHAT_SEED_DATABASE_URL` for that same database and `CHAT_SEED_PASSWORD` (12–128 characters).

```sh
npm run db:migrate
npm run chat:seed:local
```

The seeder refuses production/Railway/non-loopback/foreign database names and unknown accounts. Its local-only ownership/nonce manifest and advisory lease prevent adoption and concurrent initialization. Official Better Auth registration uses fictional `ts-chat-001.*@example.test` accounts; successful reruns check the same private password without changing credentials or reviving completed fixture state. This is never automatic production tutor verification. Eleven synthetic accounts support sixteen rooms: the earlier five accounts/fourteen rooms retain their keys and identifiers, and new cases add a second verified owner, an empty verified tutor, unverified/restricted/under-18/unknown-age tutors, a private draft and the second tutor's private room. The six platform examples, tutor public/approval/private and locked/archived/suspended/revoked-owner/full examples remain. No room is inserted by migrations. Use the fictional administrator for oversight and each eligible tutor for their own management, following the [six-persona manual instructions](tutor-room-management.md#database-and-local-fictional-accounts). No ordinary participant UI is added.

## Migration, rollback and next tickets

Apply `npm run db:migrate` through the current migration principal **through 026 before running the current web and realtime applications**. It serializes additive migrations in one transaction. Migrations 001–020 are not rewritten. Migration 018 remains the corrective prerequisite and replaces the membership guard with an explicitly NULL-safe draft exception: the only newly admitted draft member is the non-null tutor owner's compulsory initial membership in an unexpired draft. Draft platform rooms and unrelated draft tutor memberships are rejected by PostgreSQL with `23514`; locked/archived/suspended/expired admission also remains denied. Migration 019 adds durable administrator creation requests and independent rate budgets; 020 adds their separate tutor equivalents. They create no rooms or memberships and change no existing message, membership, audit or private-messaging records.

Migration `021_chat_room_lifecycle_and_audit_corrections.sql` replaces the existing room/audit integrity guards without adding tables, columns, privileges or rewriting records. Direct suspended → archived updates fail with `23514`. Administrator destinations from suspension are draft, active or locked; active/locked recovery still checks current owner eligibility, expiry and supported audience. Ordinary archival retains existing authorised historical reading. Runtime creation writes `{status: "draft"}` or `{status: "active"}` to its single `room_created` audit; the database retains the strict metadata allowlist and legacy empty-metadata compatibility. Presentation distinguishes draft creation, immediate publication and legacy unknown creation, without historical inference or backfill.

### Historic suspension diagnostic

Run this read-only query only through an authorised connection for administrator review. It identifies archived rooms whose audit contains a direct suspension-to-archive transition; it does not prove current intended access or justify an automatic status change. Audit history may be incomplete or followed by later deliberate decisions. No corrective startup job or migration changes these room statuses.

```sql
SELECT r.id, r.name, r.status AS current_status,
       a.id AS archival_audit_id,
       a."createdAt" AS archived_after_suspension_at,
       a."actorIdentityId"
FROM chat_room r
JOIN chat_room_audit_event a ON a."roomId" = r.id
WHERE r.status = 'archived'
  AND a."eventType" = 'room_status_changed'
  AND a.metadata @> '{"previousStatus":"suspended","status":"archived"}'::jsonb
ORDER BY a."createdAt" DESC, a.id DESC;
```

The shared administrator/tutor session boundary treats authority `429`/server/network/timeout failures as temporary: it retains the same hidden, inert form only in React memory, with its original scope/version/request UUID. Requests time out after ten seconds, retries use bounded backoff and Retry-After, and stale/overlapping work is fenced. A valid same-scope current-authority response restores it; confirmed loss, sign-out or changed scope clears protected state. See the management guides for recovery controls and security limits.

Portal-rendered confirmation dialogs use that same presentation fence, with guarded confirmation/focus restoration; merely hiding the form's DOM ancestor would leave a portal exposed. Healthy background checks retain focus and open dialogs. Administrator editing also pins its original room-version/request snapshot across same-room server refreshes.

All pre-018 `removed`/`restricted`/`banned` memberships receive a conservative `platform_admin` layer with source `legacy_unknown` and no invented imposing identity. Old audit JSON or the original actor's current role is not used to downgrade authority. These backfills preserve the existing member's status, cursor, history boundary, generation and optimistic version; the new revision starts at zero. A current administrator must explicitly review/clear a legacy restriction before restoration.

Existing active platform-draft memberships are restricted safely with a `platform_admin`/`draft_integrity` layer. Current state cannot prove that a membership originated through the NULL bug: a legal migration-017 active → suspended → draft lifecycle can produce the same state. The migration deliberately quarantines all such current memberships under the corrected draft invariant. Their original messages, joined/history boundary, read cursor and previous audits remain; generation/version/revision advance to fence stale authority. A truthful machine audit uses a null actor rather than attributing repair to the creator. After room reactivation, an administrator must explicitly restore access subject to current eligibility and the normal restoration checks. No account, message or ownership is deleted or silently granted access. Assign reviewed writer grants separately; existing realtime/notification principals receive nothing automatically.

Rollback retains the additive schema/history, including durable administrator and tutor request records. No down migration or automatic drop of populated chat tables is provided. Pre-correction binaries must not be assumed compatible with the new layer-enforcing moderation guards; use a compatible reviewed forward fix rather than deleting restrictions or reverting migration 017. Database restoration, destructive retention and ownership transfers require an explicit operational procedure. Existing private messaging remains a separate domain. Administrator/tutor management adds no startup dependency on room subscriptions and no realtime/notification grants or readiness requirements.

TS-CHAT-002 supplies administrator management, TS-CHAT-003 eligible tutor-owned creation/management, TS-CHAT-004 the member directory, TS-CHAT-005 permission-filtered search, TS-CHAT-006 secure self-service joining/leaving/rejoining, TS-CHAT-007 invitations/approval, TS-CHAT-008 persistent HTTP conversations and TS-CHAT-009 authenticated live group delivery over the shared canonical domain. TS-CHAT-010 adds opt-in occupancy; TS-CHAT-011 adds the separately consented typing described below. TS-CHAT-012 adds persistent private group unread counts and offline reconciliation using the existing membership cursor. Moderation content tooling, reactions, group notifications, ownership recovery/quotas, supervised safeguarding, production load/resilience and video integration require their later tickets. See the [unread handover](ts-chat-012-handover.md), [live messaging handover](ts-chat-009-handover.md) and [occupancy handover](ts-chat-010-handover.md) for their respective validation and limitations; historical handovers retain their original evidence.

## Live group typing indicators (TS-CHAT-011)

The existing room conversation reserves one compact line immediately above the composer for permitted typing activity. One person reads “Sarah is typing…”, two read “Sarah and James are typing…”, three show three names, and four or more show two names plus the authorised remaining count. Labels use the existing bounded room display-name projection and stable ordering. Duplicate names never gain identifying suffixes. The current account, including its other devices, is excluded.

**Account → Privacy → Show when I’m typing in chat rooms** is a new separate opt-in, disabled by default. Existing room visibility choices are not expanded into typing consent. Publication requires both this setting and **Show when I’m online in chat rooms**. Turning off presence immediately stops disclosure; turning off typing leaves presence enabled. Private presence, read receipts and notification settings stay independent. A reader can receive authorised typing without sharing their own.

Only genuine composer edits publish: ordinary input, paste, replacement and IME completion. Focus, navigation keys, restored drafts, received messages and reconnection do not. Continued editing refreshes at most once per three seconds; inactivity stops after four seconds. Sending, disabling the composer, leaving/hiding the room, disconnecting or losing authority clears the source. Lost stops expire on the server within eight seconds and on the client within its ten-second safety bound. A new genuine edit is required after recovery.

The server enforces current canonical read/send policies, active visible subscriptions, admission/session/account/owner eligibility, both consents and bilateral blocking. Owner/moderator/administrator/guardian status cannot bypass these requirements. Ordinary members of owner-only rooms can read permitted activity while remaining unable to publish. Locked rooms deny posting to every participant, so no current typing source can publish there. Archived, suspended, expired and draft rooms expose none. Multiple legitimate sources aggregate by account; one stopping preserves another active source. Hidden activity changes neither the unrelated viewer's typing metadata nor occupancy lease/cursor.

Typing uses the existing connection and room subscription. It is separate from messages, history pagination, unread/read state, participant pagination, occupancy renewal and notifications. It stores no draft, typing timestamp, activity history or durable signal and performs no per-keystroke database work. The compact reserved line, reduced-motion dots and coalesced polite announcement preserve the composer, focus, draft and reading anchor on desktop and mobile.

TS-CHAT-011A calculates one shared account population per room update, retains bounded viewer presentation state and yields between bounded work batches. A combined indicator expires at the earliest deadline of any permitted account contributing to its names or count; another typist cannot keep an expired name or aggregate visible when a correction is lost. Multiple devices of one account contribute their latest legitimate source deadline. Hidden and self activity never contributes to this expiry. See the [corrective handover](ts-chat-011a-handover.md) and [room typing benchmark](chat-room-typing-benchmark.md) for measured complexity, scheduling, expiry regressions and clean browser results.

TS-CHAT-011B prevents ongoing accepted edits from repeatedly restarting that bounded calculation before viewers can receive it. TS-CHAT-011C extends that progress to mixed starts, refreshes and explicit stops. A stop removes its exact source immediately and updates any captured account contribution before later frames, while the running viewer cursor and one bounded follow-up remain intact. Another active device still contributes once; a genuine restart cannot inherit the stopped source's old captured deadline. Hiding, losing authority and reaching expiry retain their existing safety fences. The [011B handover](ts-chat-011b-handover.md) preserves positive-activity evidence, and the [011C handover](ts-chat-011c-handover.md) records mixed-activity correctness, performance and validation. Typing remains an optional, ephemeral signal during continuous revocation or unavailable authority.

Apply additive migration027 and the narrow new typing-consent SELECT grant before updated realtime/web binaries, retaining a single realtime replica. See the [event/deployment guide](realtime.md#live-room-typing-ts-chat-011) and [011 handover](ts-chat-011-handover.md) for exact contracts, resource/rate bounds, rollback, current test results and controlled workload limits. Run `npm run chat:test:typing` only with the existing fictional-account, owned loopback PostgreSQL/browser infrastructure.

## Live room occupancy and participants (TS-CHAT-010)

The conversation header retains its durable membership/capacity figures and adds an accessible online indicator. This count includes distinct currently authorised accounts viewing that room and explicitly sharing room presence, filtered for the current viewer. It is not a socket count, membership count, hidden-user count or permanent attendance record. Several tabs/devices for the same account count once. A directory/detail page or an inactive connection does not publish room occupancy.

**Account → Privacy settings → Show when I’m online in chat rooms** is a separate opt-in, disabled by default. The setting previews the exact bounded chat display label and explains disclosure of that label and room role to permitted group members. Private-message presence remains independent. Non-sharing members may still view permitted occupancy and receive a private notice about their own preference. Owners/moderators do not bypass another member's consent, and platform rooms have no invented human owner entry.

Current canonical adult account, tutor verification, messaging, session, room ownership, membership/admission/restriction, audience and bilateral-block policies apply before emission and pagination. Active and locked rooms support occupancy; archived historical reading does not. Suspended, draft, expired or ineligible-owner rooms cannot expose it. Ordinary peer blocks hide each account from the other's list and count without removing unrelated permitted participants. Blocked-only or unconsented activity does not change the unaffected viewer's revision or produce unnecessary activity summaries.

Selecting the indicator opens a 280 px right sidebar from 1,280 px width, or an accessible right-hand dialog sheet below that breakpoint. It displays approved labels, initials, owner/moderator roles and self markers, with bounded 50-person pages. The complete count includes authorised people beyond the current page. Opening/closing the panel preserves conversation history, reading anchor, draft, rejected-text recovery and unknown sends; it does not create another subscription or cause message-history requests.

The existing room subscription and authenticated Socket.IO connection carry count summaries, scoped visibility and participant-page acknowledgements. Presence is ephemeral. Hiding/leaving the conversation, withdrawing consent and authoritative security changes remove visibility promptly. Unexpected transport loss may use a server-controlled grace of at most 7.5 seconds. TS-CHAT-010A renews exact-view authority on fixed wall-clock 30-second boundaries, independently of messages, first arrival and shared cache refresh, with a maximum 45-second lease. Blocked/non-sharing activity cannot move the unaffected viewer's expiry or invalidate its authorised cursor. New/replacement views require fresh authority binding. Failed newcomer admission retains unaffected authority only until its current deadline; stale information is concealed rather than shown as zero. Optional occupancy failure leaves authorised HTTP chat available.

Positive visibility now receives an optional scoped acknowledgement and has a separate four-action burst with bounded client retry; it cannot silently consume the participant-page budget and strand a visible room. Hiding remains immediate even when rate limited. A loading participant panel retains explicit expanded state so the same trigger can close it before a roster arrives. These corrections preserve the conversation and add no message-history reads. See the [TS-CHAT-010A corrective handover](ts-chat-010a-handover.md) for root causes, lifecycle boundaries, rollout order and current validation; the original handover retains its historical evidence.

Deploy **one realtime replica**: the occupancy service holds shared local snapshots and does not provide global counts across independent replicas. Apply `026_chat_room_presence_privacy.sql` first; it adds only the default-false room preference and updates existing privacy guards/notifications. Extend restricted realtime SELECT grants for `user.name` and `account_presence_preference.shareRoomPresence`, retaining existing policy grants. A restricted web writer using column privileges also needs the new preference column. See the [event, grant, resource-limit and manual verification details](ts-chat-010-handover.md). No presence transition, heartbeat or last-seen history is written.

## Message replies and quoted originals (TS-CHAT-021)

Reply in a message menu selects its authored body, including your own message or
a reply. The composer shows a compact plain-text preview. Switching, Cancel reply
and Escape preserve the draft; Enter sends, Shift+Enter adds a line and IME Enter
does not send. An invalidated selection requires explicit cancellation or another
original, never an automatic ordinary-message fallback. Delivered replies remain
ordinary chronological messages with one visual quote, without nested threads.

Only a nullable immutable original-message ID is stored. Every public projection
revalidates the original against current room, membership history, moderation and
bilateral-block authority. Unavailable originals expose only the unavailable
state, with no ID, author, excerpt, sequence or reason. Removing a reply does not
remove its original; removing an original does not remove authorised replies.

A quote uses the existing context controller, account budget, cooldown and request
epochs. It never marks skipped messages read or fetches all intervening history.
Creation requires the strict boolean server flag `CHAT_MESSAGE_REPLIES_ENABLED`
(default false); stored replies are projected independently of this flag. See
[the detailed contract and qualification](ts-chat-021-handover.md).

## Room mentions

Type `@` after whitespace, an opening bracket or at the start of the message.
Use the arrow keys and Enter, or select a result by pointer. Escape closes the
picker first. Shift+Enter adds a line. The numbered selections correspond to
`@Participant` markers in text order. Use their remove buttons to remove a
selection. Plain text, pasted names and quoted originals never create mentions.
Unavailable selections require explicit correction.

Only recent authors from your permitted history can appear. The server uses
the latest 256 room messages as a bounded candidate window, checks admission,
current read authority and blocking, and excludes ambiguous names. There is no
online status or privileged member search. Search and quotes use generic markers.
See [TS-CHAT-022](ts-chat-022-handover.md) for wire formats and limits.
