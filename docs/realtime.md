# Realtime service

## Group notification delivery (TS-CHAT-013)

The existing connection carries a distinct, strictly validated account-private `chat:notification` and `chat:notifications-reset`. A fixed-deadline bounded publisher uses current set-based message visibility, exact sessions and persistent preferences; it has no per-recipient queries, recipient outbox or preference allow-cache. Security fences precede ordinary dispatch; listener recovery drops optional alerts and durable unread recovers missed messages. Old unread and group transport contracts remain unchanged. See [notification contracts, rollout and rollback](chat-room-notifications.md) and [executed evidence](ts-chat-013-handover.md).

## Exact membership invalidation (TS-CHAT-012A)

Internal `chat.room.membership_changed {roomId,userId}` identifies the account affected by a committed membership change. Migration 029 supplies the subject that the legacy room-only event omitted. The strict parser and pre-dispatch fence retire that account's unread/room/typing/occupancy authority immediately, including running admissions. Unchanged viewers receive no membership-activity unread hint and retain safe work; ordinary incoming/read changes coalesce behind finite running reconciliation. Missing subjects and legacy room/configuration/account/recovery events retain conservative fences.

The browser event stays exactly `chat:unread-changed {version:1,reset:boolean}`. No room/member identifier, hidden activity, count or cursor is added. Existing queue limits, single-flight ownership, authority generations and cleanup remain in force. Update compatible realtime listeners before enabling migration 029 emission; retain compatible parsing on rollback. The [TS-CHAT-012A handover](ts-chat-012a-handover.md) records continuous-input, expiry-renewal, security and resource evidence separately from the earlier ticket.

## Group unread reconciliation (TS-CHAT-012)

`chat:unread-changed {version:1,reset:boolean}` is an account-private hint on the existing connection. Ordinary committed incoming messages and that account's committed reads use `reset:false`; access/visibility withdrawal and listener recovery use `reset:true` to clear and fence stale private snapshots. The event exposes no room identifier, body, hidden author, count, membership, cursor or read timestamp. Read cursors are never broadcast to peers.

The existing transaction publisher emits `chat.room.read_changed {userId}` after actual cursor advancement; rollback emits nothing and idempotent writes emit nothing. Existing PostgreSQL message/access/account events are reused. The service captures each message identifier before ordinary room-event coalescing, batches up to 512 change keys for 40ms, and queries currently eligible connected recipients in slices of 1,000. It does not enumerate message-recipient records or establish full-room subscriptions for navigation counts. One active pass preserves finite progress, while one bounded follow-up records arrivals during work. Overflow or a failed targeting query uses one generic recovery reset rather than losing a final withdrawal.

Clients reconcile exact PostgreSQL summaries rather than incrementing counters. One active request, a fixed 200ms coalescer, finite retries, account/session fences and a visible-page 60–70 second integrity check handle duplicate/out-of-order/missed hints. Initial load, authenticated reconnect, listener recovery and online/visible/focus return also refresh. Active conversation reads use their separate fixed 500ms coalescer and current opaque membership authority. Temporary transport/database failure never means zero.

Each existing listener replica can target its own authenticated connections and recover counts from shared PostgreSQL state. Existing single-replica occupancy/typing and transport-affinity limitations remain; this feature adds no adapter, Redis, extra Socket.IO connection, variable or service. Migration 028 only extends the existing web rate-limit action constraint; current restricted realtime metadata grants already suffice and message bodies/read positions remain ungranted. See the [handover](ts-chat-012-handover.md) for deployment and validation.

TS-RT-001 introduced the independent Socket.IO process. TS-RT-002 authenticates connections with short-lived, single-use Better Auth tickets. TS-RT-003 adds protected user/session rooms and monitored sessions. TS-RT-004 adds the persistent browser provider and typed hooks. TS-RT-005 adds transactional PostgreSQL notifications and authoritative access invalidation. TS-RT-006 delivers live unread totals. TS-RT-007 adds incoming conversation history and personal metadata synchronization through minimal signals followed by authorized HTTP reads. TS-RT-008 adds durable messaging recovery, TS-RT-009 ephemeral typing, TS-RT-010 optional adult presence and TS-RT-011 delivery/optional read receipts. TS-RT-012 adds an optional bounded browser-push processor within this process, with an isolated pool and readiness endpoint. TS-RT-013 adds a separate optional unread-email processor and pool within the same lifecycle. Only authenticated connections can use `system:ping`.

## Architecture

| Process | Local endpoint | Responsibility |
| --- | --- | --- |
| `tutorseekers-web` | `http://localhost:3000` | Next.js, Better Auth, ticket issuance, browser provider/hooks, existing database access and UI |
| `tutorseekers-realtime` | `http://localhost:3001` | Node HTTP server, Socket.IO authentication, user/session rooms, private delivery, dedicated database listener, session validation, cleanup, health and readiness |

Both processes use one root npm package and the same PostgreSQL database, but start and build independently. Realtime uses `node:http` and `pg`; it does not import Next.js or Better Auth and does not require `BETTER_AUTH_SECRET`, OAuth credentials or browser cookies. The web process works without realtime. Different Railway domains are supported because the browser sends a ticket rather than sharing authentication cookies with realtime.

The protected `/messages` workspace uses authenticated HTTP APIs; `/lessons` remains a placeholder. The global badge displays authoritative unread messages across tabs/devices without opening Messages. Existing messaging eligibility and permissions remain unchanged. PostgreSQL notifications carry minimal access and messaging signals; open history, previews and ordering update through HTTP reconciliation. Optional presence uses the same connection and server-authorized conversation subscriptions, without adding conversation or lesson rooms. Migration 008 extends the existing API rate-action check, 009 adds focused access notifications, 010 adds targeted direct-block/closure reply-permission signals, and 011 adds durable participant read-access generations for local draft disposal. Migration 012 supplies the content-free recovery journal; 013 introduced an explicit presence preference/version and its narrow SELECT grant, while 014 adds exact delivery/read evidence. These foundations add no cached count table. Optional migration 015 adds encrypted push registrations and a durable notification mailbox; its dependency, configuration and processor permissions are separate from the Socket.IO foundation.

```mermaid
sequenceDiagram
    participant Browser
    participant Web as Next.js / Better Auth
    participant DB as PostgreSQL
    participant RT as Realtime Socket.IO
    Browser->>Web: Sign in using existing Better Auth flow
    Browser->>Web: POST /api/realtime/ticket (web session cookie)
    Web->>Web: Check Origin / CSRF and fresh Better Auth session
    Web->>DB: Validate current session, role and ban; atomically limit issuance
    Web->>DB: Store SHA-256 ticket hash with session and capped expiry
    Web-->>Browser: {ticket, expiresAt}, Cache-Control: no-store
    Browser->>RT: Socket.IO handshake auth: {ticket}
    RT->>DB: Atomically DELETE ticket and resolve current session/user
    DB-->>RT: Minimal trusted identity
    RT->>RT: Populate socket.data and discard handshake auth
    RT->>RT: Prepare server-owned user/session rooms
    RT->>RT: Register monitoring/handlers and mark ready
    RT-->>Browser: Accept connection
    loop While sessions are connected
        RT->>DB: Validate deduplicated session IDs in bounded batches
        RT->>RT: Disconnect revoked, expired, banned or stale-role connections
    end
```

Relevant files:

```text
src/app/api/realtime/ticket/route.ts  # web-only POST endpoint
src/lib/realtime-ticket-*.ts         # testable issuance/store/HTTP behavior
src/lib/realtime/                    # browser controller, transport, ticket fetch and retry state
src/components/realtime/             # persistent provider, scoped bindings and auth invalidation
src/hooks/use-realtime*.ts           # typed connection/status/event hooks
shared/account-roles.ts              # browser-safe role definitions
shared/realtime/                     # browser-safe events, socket data and errors
shared/server/realtime-ticket.ts     # Node crypto; never import into browser code
shared/server/realtime-auth-config.ts
shared/server/realtime-event-publisher.ts # parameterized transactional pg_notify; Node only
shared/realtime/database-event*.ts    # strict internal database contract; distinct from browser events
realtime/src/database.ts             # bounded authentication/messaging pg pool
realtime/src/push/runtime.ts         # optional push processor and separate bounded pool
realtime/src/email/runtime.ts        # optional unread-email processor and its separate bounded pool
realtime/src/notifications/           # dedicated pg Client, parser boundary, bounded dispatcher and handlers
realtime/src/auth/                   # redemption, middleware, monitoring, cleanup
realtime/src/auth/expiry-queue.ts     # indexed minimum heap for trusted expiry
realtime/src/connections/            # server-only room naming and management
realtime/src/readiness.ts            # coalesced/cached readiness probes
realtime/src/server.ts               # construction, listening and lifecycle
db/migrations/004_realtime_auth_tickets.sql
db/migrations/005_realtime_notifications.sql
tests/realtime-*.test.ts             # isolated Node/Socket.IO tests
tests/integration/realtime-auth.test.ts # real disposable PostgreSQL suite
tests/integration/realtime-notifications.test.ts # transactions, triggers, recovery and targeted delivery
tests/browser/realtime-browser.test.ts # installed browser + production web + disposable PostgreSQL
benchmarks/realtime-session-monitor.ts # opt-in compiled scheduler benchmark
```

Only browser-safe contracts belong in client imports. The web import boundary rejects `realtime/src` imports; Node server modules and cryptographic utilities stay outside browser code.

## Local development

Use Node.js 24, npm and Docker with Compose v2 for PostgreSQL/PostGIS. From repository root:

```sh
npm ci
npm run setup:local
npm run dev:all
```

Setup creates `.env` only when missing, preserves existing values, starts local PostgreSQL and applies pending migrations without resetting data. Existing installations need `npm run db:up` followed by `npm run db:migrate`, plus the narrow messaging, recovery-maintenance and privacy/receipt grants for restricted realtime principals. Live group conversations require migration 025 and the [precise room grants below](#live-group-conversations-ts-chat-009). Optional push and email remain disabled until explicitly configured and use their separate [push](browser-push-notifications.md#migration-roles-and-deployment) and [email](message-email-notifications.md) processor grants. Never replace a working `.env` or reset an existing database to install a notification channel.

| Command | Behavior |
| --- | --- |
| `npm run dev` | Next.js only, normally port 3000 |
| `npm run realtime:dev` | Realtime only, normally port 3001, with automatic source restart |
| `npm run dev:all` | Both watchers; stopping the supervisor stops both processes |
| `npm run realtime:typecheck` | Strict source, shared-contract and realtime test checks |
| `npm run realtime:client:typecheck` | Strict browser controller, React bindings and client/component/browser test checks |
| `npm run realtime:test` | Isolated configuration, HTTP, authentication and Socket.IO tests |
| `npm run realtime:test:db` | Explicit real PostgreSQL integration suite described below |
| `npm run realtime:test:browser` | Real installed Chromium/Edge integration with explicit local URLs and a disposable database |
| `npm run realtime:benchmark` | Three-run median comparison at 1k, 2k, 4k, 8k and 20k simulated connections |
| `npm run realtime:build` | Compile Node source and required shared modules to `dist/realtime/` |
| `npm run realtime:start` | Run compiled `dist/realtime/realtime/src/index.js` without TypeScript tooling |
| `npm run messaging:test:push` | Real permission/service-worker workflows with authenticated APIs and controlled encrypted delivery |
| `npm run messaging:benchmark:push` | Isolated durable push queue, retry/lease, cleanup and query-cost workloads |

Realtime now requires `DATABASE_URL` at runtime. It can listen while PostgreSQL is temporarily unavailable: `/health` remains a process diagnostic, `/ready` reports unavailable, and authentication fails closed. Builds and type checks require neither credentials nor a live database. Authenticated connections require the migrated database.

Realtime commands load root `.env` using Node's `--env-file-if-exists=.env`, consistently with the migration scripts. Shell/Railway variables override `.env`. Realtime does not load Next.js-specific `.env.local` or expand `$OTHER_VARIABLE` references. An inherited `PORT` takes precedence over `REALTIME_PORT`; unset `PORT` locally when running both services. Port 3000 is reserved for local Next.js and rejected by realtime outside production.

Browser cookies are scoped by hostname, rather than port. For local verification that realtime receives no web cookies, keep web at `http://localhost:3000` and set `NEXT_PUBLIC_REALTIME_URL=http://127.0.0.1:3001` before starting/building web. The realtime allowlist still contains the web origin, `http://localhost:3000`. With the example's same-host URLs, browsers may attach host cookies to WebSocket upgrades despite `withCredentials: false`; the service never uses them for authentication. Production should use the separate public web and realtime domains.

## Environment variables

| Variable | Default / bounds | Service |
| --- | --- | --- |
| `DATABASE_URL` | Required PostgreSQL URL | Both; same database, preferably separate database principals |
| `BETTER_AUTH_URL` | Existing exact web origin | Web only; also authoritative Origin for ticket issuance |
| `BETTER_AUTH_SECRET` | Existing stable signing secret | Web only |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Existing optional provider settings | Web only |
| `REALTIME_TICKET_TTL_SECONDS` | 60; integer 5–300 | Web only |
| `REALTIME_TICKET_RATE_LIMIT_PER_MINUTE` | 30; integer 1–300 | Web only |
| `NODE_ENV` | Realtime defaults to development; set production on Railway | Both deployment processes |
| `PORT` | Railway supplies it; highest port precedence | Each Railway service independently |
| `REALTIME_PORT` | 3001 locally; 1–65535 | Realtime |
| `REALTIME_ALLOWED_ORIGINS` | Local `http://localhost:3000`; explicit comma-separated allowlist required in production | Realtime |
| `REALTIME_LOG_LEVEL` | `info`; `debug`, `info`, `warn`, `error` | Realtime |
| `REALTIME_SESSION_CHECK_INTERVAL_SECONDS` | 60; integer 1–300 | Realtime |
| `REALTIME_DB_POOL_MAX` | 5; integer 1–20 | Realtime |
| `REALTIME_AUTH_TIMEOUT_MS` | 5000; integer 250–15000 | Realtime |
| `REALTIME_LISTENER_DATABASE_URL` | Optional; defaults to `DATABASE_URL`; same intended database through a direct/session-preserving connection | Realtime only, private |
| `REALTIME_LISTENER_CONNECT_TIMEOUT_MS` | 5000; integer 250–15000 | Realtime |
| `REALTIME_LISTENER_RETRY_MAX_MS` | 30000; integer 1000–60000 | Realtime |
| `REALTIME_EVENT_CONCURRENCY` | 4; integer 1–8 | Realtime dispatcher |
| `REALTIME_EVENT_QUEUE_MAX` | 1000; integer 1–10000 | Realtime pending distinct targets |
| `NEXT_PUBLIC_REALTIME_URL` | Local `http://localhost:3001`; required public HTTPS origin in production | Web browser build; public, contains no secrets |
| `REALTIME_TEST_DATABASE_URL` | Explicit local disposable test database only | Integration test command only |

Allowed origins are exact HTTP(S) origins: scheme, hostname and optional port. Credentials, paths, queries, fragments, wildcards and `null` are rejected; an optional trailing slash is normalized. Missing or malformed production configuration fails safely without echoing its value. Pool acquisition and database statements are capped at two seconds each (or the smaller configured auth timeout); the driver query deadline adds a 100 ms safety margin and idle connections expire after 30 seconds.

Keep secrets out of `NEXT_PUBLIC_*`: Next.js exposes those variables in browser builds. Realtime receives no Better Auth secret or session token. Do not set `NODE_ENV=development` in shared `.env`, because the installed Next.js production build rejects that setting; development is already the realtime default.

Optional push uses `WEB_PUSH_ENABLED=false` by default. Its public VAPID key is safe to expose; its storage-encryption key, private VAPID key and database credentials are secrets. The website needs `WEB_PUSH_ENABLED`, `NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY` and private `WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY` at runtime. Configure the public key consistently for the web build/deployment; the current push client obtains it from the authenticated runtime status API. Only the processor needs `WEB_PUSH_VAPID_PRIVATE_KEY` and `WEB_PUSH_VAPID_SUBJECT`, plus the same public/storage keys. Optional `WEB_PUSH_DATABASE_URL` selects a separately restricted processor principal against the same application database; otherwise the isolated push pool reuses `DATABASE_URL`. No Better Auth secret, OAuth credential or cookie is added to realtime. See the [complete variable table and bounded settings](browser-push-notifications.md#configuration).

The browser reads the literal `process.env.NEXT_PUBLIC_REALTIME_URL` reference so Next.js can replace it at build time. Changing the deployed URL requires a new web build. It must point to the public realtime origin, never a Railway private hostname, database URL or credential-bearing URL. Missing/invalid production configuration disables realtime with a sanitized diagnostic while the website continues to work; it does not fall back to localhost or fail the build. Plain HTTP is allowed for explicit loopback development/test origins. The exact web-origin allowlist is configured independently on realtime.

## Live group conversations (TS-CHAT-009)

TS-CHAT-009A adds one protected HTTP reconciliation operation for retained-ID permission checks and the next message page. The existing durable 120-read account allowance is unchanged. Automatic starts are spaced by at least 2.1 seconds, with one in-flight operation and one pending intent; numeric or HTTP-date `Retry-After` pauses reads and schedules guarded catch-up. Policy invalidation still conceals immediately, and confirmed loss cancels recovery and clears protected state. A saved send acknowledgement finishes the send independently of later history reads; unknown outcomes retain their exact UUID/body. Trusted send rejections retain editable text without filling the unknown queue, and sending never resumes automatically.

Room-source capacity exhaustion returns temporary `UNAVAILABLE`. The existing authenticated socket can be admitted lazily after a source slot is released, without retaining a rejected-socket index or opening another connection. Subscription recovery retries after 1, 2, 4, 8 and 16 seconds, then waits for foreground or manual access verification to restart. Session verification similarly keeps one running request and one latest pending intent, with abort/epoch guards across rapid focus changes, BFCache, StrictMode, account changes and unmount.

See [the corrective handover](ts-chat-009a-handover.md) for current validation, locale prerequisites and measured request counts.

The existing provider/socket also supports the protected room workspace. The browser sends `chat:room:subscribe` / `chat:room:unsubscribe` with exactly `{roomId,subscriptionId}` (UUIDs). Subscribe acknowledges success with the same identifiers, or a safe rejection code. Server events `chat:room:changed` and `chat:room:access-changed` carry only `{version:1,roomId,subscriptionId}`; `chat:room:unavailable` adds `reason:'access'|'temporary'`. Clients never select internal Socket.IO room names or send identities/roles. Private message contracts remain unchanged.

Migration `025_chat_room_live_notifications.sql` publishes `chat.room.message_created` (`roomId,messageId`), `chat.room.access_changed` (`roomId`) and `chat.room.account_changed` (`userId`) in the existing strict database envelope on `tutorseekers_realtime`. One successful insert emits one transactional hint independent of durable membership size; rollback/idempotent replay emits none. Existing account/session/profile notifications are reused. The same listener and authentication pool process current local subscriptions, including owner-related invalidations; no body or message preview enters PostgreSQL notifications or Socket.IO payloads.

Subscription registration and message delivery use current SELECT-only snapshots and the canonical chat read/send functions. Current session, audience, account/tutor eligibility, active membership, owner blocks, lifecycle and expiry all apply. The service compares an internal exact-admission/history/restriction fence and filtered bigint watermark, so blocked-only activity is suppressed without excluding unrelated readers. A single indexed expiry scheduler/shared permission lease, bounded queues, same-session lookup deduplication and four concurrent operations cap work without per-member timers/connections. A listener outage temporarily invalidates live verification; resubscription/reconciliation catches missed commits without another send.

Subscribe acknowledgements belong to the exact current connection and room subscription, with at most 12 outstanding requests across running and queued work. Security revision changes preserve those requests for a fresh authoritative lookup instead of losing them with obsolete work. Each running lookup can settle only requests accepted before its captured request ceiling; a later request awaits its own fresh work. Every positive acknowledgement rechecks current identity, subscription, revision, service health and session/room expiry, including between reentrant callbacks. Replacement, unsubscribe, disconnect and shutdown settle retired requests once with a safe negative result and release their resources. Temporary lookup or join failures reject only that work's requests, and queue rejection rejects only the new request. [Permanent acknowledgement regressions](../tests/realtime-room-admission-acknowledgements.test.ts) cover these ownership and cleanup boundaries.

The same bounded permission queue prioritises current security-forced work, pending acknowledgements owned by that queued request ceiling, and due finite posting-expiry checks. When both classes have demand, at most three urgent worker starts precede the oldest ordinary start; each class retains FIFO order and running keys remain single-flight. This keeps fresh admission and withdrawal from waiting behind message fan-out while ordinary and smaller-room work continue. [Scheduling regressions](../tests/realtime-room-scheduling.test.ts) cover both classes, expiry revalidation and cleanup. Priority never grants authority itself or changes the four-worker default, queue limit, lease or database query contract.

Ordinary callback-free queue overflow preserves only an already joined, current, healthy, available view without a security fence or expired session, room or posting deadline. Its first deferred deadline and any later force debt stay owned by that exact view in the existing source expiry heap. Newly freed queue slots admit due work before another fixed-order fan-out can refill them, with at most 50 due entries processed per turn. A saturated queue uses a bounded retry wake without postponing the fairness anchor; health loss suspends that wake until the existing retry lease or earlier hard expiry. Security, new acknowledgement, expired and unhealthy paths still fail closed. [Overload regressions](../tests/realtime-room-overload.test.ts) cover retained occupancy/typing, tail and smaller-room progress, deadlines, health recovery and callback-driven shutdown without adding a queue, timer, query or capacity allowance.

The browser subscribes after attaching listeners and retrieves missing messages after every accepted subscription/reconnection. Minimal signals trigger bounded HTTP incremental retrieval through TS-CHAT-008. A fixed 100ms coalescer, one in-flight request and a dirty bit retain the final burst update. Ordinary messages retain composer focus/drafts and scroll anchors. Confirmed denial clears all protected state; temporary transport failure preserves safe HTTP functionality. There is no additional Socket.IO instance or continuous browser polling.

Apply migrations through 026 using the existing migration principal before enabling the current room messaging and occupancy version of realtime. Migration 025 provides live message hints; 026 adds separate opt-in room presence. Extend an existing restricted realtime role with these room-policy columns and the narrow occupancy additions below (substitute its actual name/schema):

```sql
GRANT SELECT (id,"ownershipType","ownerIdentityId","createdByIdentityId",visibility,audience,status,
  "postingMode","maxMembers","nextMessageSequence",version,"expiresAt")
  ON TABLE public.chat_room TO realtime_service;
GRANT SELECT ("roomId","identityId","membershipRole","membershipStatus","leftAt","joinedAt",
  "membershipGeneration","restrictionRevision","historyStartSequence")
  ON TABLE public.chat_room_member TO realtime_service;
GRANT SELECT (id,"roomId","senderIdentityId","messageSequence")
  ON TABLE public.chat_room_message TO realtime_service;
```

Existing session/user/profile/identity/block column grants below are reused. No room message body, room name, description, rules, member read position, write permission or new EXECUTE grant is needed by realtime. TS-CHAT-010 separately requires the bounded, explicitly consented account-name projection and room privacy flag described next. Readiness verifies the installed triggers and exact metadata columns when chat tables exist, while private-only legacy test schemas retain their earlier readiness requirements. Room subscriptions fail safely when group migrations/grants are missing.

For an already restricted **web writer**, retain its existing business permissions and grant execution of the new invoker-only trigger/publisher functions; PUBLIC execution remains revoked:

```sql
GRANT EXECUTE ON FUNCTION public.chat_room_publish_live_change(text,uuid,uuid,text),
  public.chat_room_live_message_changed(),public.chat_room_live_configuration_changed(),
  public.chat_room_live_membership_changed(),public.chat_room_live_account_changed()
  TO web_service;
```

No new environment variable is required for production: retain the existing exact web origin, public realtime build URL, same database and direct listener connection. For isolated browser verification, `npm run chat:test:live` requires `CHAT_TEST_DATABASE_URL` (named disposable loopback database), `CHAT_LIVE_BROWSER_WEB_URL` and `CHAT_LIVE_BROWSER_REALTIME_URL`; optionally set `CHAT_LIVE_BROWSER_SCREENSHOTS`. Build the web client with that same realtime URL first. The fixture uses fictional Better Auth accounts, a disposable restricted realtime principal, production web, real Socket.IO/PostgreSQL and guarded cleanup. See [the handover](ts-chat-009-handover.md) for actual results and three-account manual steps.

## Room occupancy and participant lists (TS-CHAT-010)

The existing room view and `subscriptionId` also carry supplementary occupancy. The browser sends strict `chat:room:occupancy-visibility` packets `{roomId,subscriptionId,visible}` and bounded `chat:room:participants` requests `{roomId,subscriptionId,revision,cursor?,limit?}`. The latter acknowledges one authorised page of at most 50 records. Server `chat:room:occupancy` carries `{version:1,roomId,subscriptionId,revision,onlineCount,sharing,validUntil}`; `chat:room:occupancy-unavailable` carries only `{version:1,roomId,subscriptionId}`. `sharing` describes the requesting account's own room preference. No second connection/subscription, HTTP roster service, generic emit or browser-selected identity is introduced.

PostgreSQL validates only current local source candidates in one bounded read-only room snapshot. Canonical read authority plus active/locked lifecycle, original admission fences and opt-in consent control publication. Bilateral blocks filter each viewer's complete population before count and pagination. Distinct accounts are deduplicated across tabs/devices. Participant records contain only room-scoped opaque ID, approved display label, room role and self marker. Cursors use authenticated encryption scoped to room/viewer/session/subscription/admission/revision. Per-view decimal revisions change for that viewer's permitted projection, own sharing choice or explicit rate-approved visible resynchronisation. This own-view recovery can advance above the client's stale-response floor without extending the cached lease or notifying other viewers; blocked/unconsented activity does not generate unchanged activity summaries. Names require explicit previewed group-disclosure consent, not merely existence in Better Auth.

One shared coalescer and indexed expiry queue bound work. Unexpected transport close/error or ping timeout may receive up to 7.5 seconds of server-controlled grace; explicit hidden/navigation/sign-out, consent withdrawal and authoritative invalidation do not. TS-CHAT-010A separates exact-view authority leases from shared cache refresh and last publication: renewal runs on fixed wall-clock 30-second boundaries, independent of first arrival or messages, with maximum 45-second leases capped by current authority. Unrelated blocked/non-sharing activity cannot move a viewer's acknowledgement expiry, invalidate its authorised cursor or cause an early availability transition. New and replacement views require their own captured authority binding; an old identity/session cache grant cannot establish consent. Opportunistic admission failure retains unaffected valid authority only until its existing expiry. Security invalidation still fences protected data immediately. Occupancy changes do not retrieve history or consume its HTTP rate budget.

Visibility packets support an optional typed acknowledgement confirming the exact room, subscription and visibility, or rejecting with `INVALID_INPUT`, `NOT_AVAILABLE`, `UNAVAILABLE` or `RATE_LIMITED` (bounded `retryAfterMs` of 1–2,000 ms). Positive visibility has a dedicated four-action burst and one token per two seconds; subscription/participant pages retain their existing 12-action bucket. Hides are immediate even when admission is exhausted. The client coalesces the latest intent behind one in-flight operation and one retry timer, with six attempts and a five-second acknowledgement timeout. Only a matching current-operation typed acknowledgement completes visibility recovery; independently validated summaries cannot cancel its retries, and emit success alone cannot confirm acceptance. Lifecycle changes fence delayed acknowledgements and cancel obsolete positive work. Participant acknowledgements retain the existing outbound byte-admission safeguard.

Migration `026_chat_room_presence_privacy.sql` must be installed before these binaries. It adds default-false `account_presence_preference."shareRoomPresence"`, preserves independent private-presence/receipt preferences and reuses `presence.preference_changed`. Extend the current restricted realtime role only with:

```sql
GRANT SELECT (name) ON TABLE public."user" TO realtime_service;
GRANT SELECT ("shareRoomPresence") ON TABLE public.account_presence_preference TO realtime_service;
```

Retain existing user/session/profile/identity/block and room-policy grants. A web writer with column-specific preference privileges also requires SELECT/INSERT/UPDATE on the new column; an existing table-wide preference grant already covers it. Realtime receives no preference write permission or message-body/read-cursor access. Current chat readiness verifies the new SELECT columns and existing enabled privacy triggers.

Run a **single realtime service replica**. Local occupancy maps and process-keyed cursors/IDs are ephemeral and cannot provide a correct global count across independent replicas. PostgreSQL LISTEN/NOTIFY distributes authoritative invalidations, not live socket membership. A future distributed implementation requires a separate service-boundary change. Restarting realtime loses occupancy only and reconnecting clients obtain fresh authority; durable membership, messages and privacy preferences remain.

The [TS-CHAT-010 handover](ts-chat-010-handover.md) retains original resource, consent and validation evidence. The [TS-CHAT-010A corrective handover](ts-chat-010a-handover.md) supersedes its lease, visibility-admission and recovery descriptions and records current validation. Deploy updated realtime before the updated web client; older clients may omit the acknowledgement, while a newer client against an old server conceals unconfirmed occupancy after bounded retries. No new migration or dependency is required by 010A. `npm run chat:test:occupancy` uses the existing disposable live-room browser fixture and compatible production build, with the established `CHAT_TEST_DATABASE_URL`, `CHAT_LIVE_BROWSER_WEB_URL`, `CHAT_LIVE_BROWSER_REALTIME_URL` and optional screenshot directory conventions. Design bounds and historical tests are not production capacity measurements.

## Live room typing (TS-CHAT-011)

Room typing reuses the authenticated room view, visible `subscriptionId`, shared Socket.IO client and existing bounded bulk room-authority snapshots. It has no SQL lookup/write/NOTIFY or HTTP operation of its own. No extra connection, room subscription, history reconciliation, participant-page request, occupancy renewal or notification is caused by a typing transition. Existing fixed authority renewal and durable privacy invalidation remain separate owners.

The strict version1 client events are `chat:room:typing-start` and `chat:room:typing-stop`, each containing only `{version:1,roomId,subscriptionId}`. Identity, session, membership fence, role, current visibility and canonical posting authority are server-derived. The start acknowledgement reports acceptance, unavailability or a bounded rate-limit deadline. Stops remain effective independently of positive admission. Extra fields, obsolete views and invalid identifiers are rejected.

`chat:room:typing-changed` is a viewer-specific `{version:1,roomId,subscriptionId,revision,displayNames,additionalCount,canPublish,validUntil}` projection. It excludes the viewer's own account, deduplicates independent sources by account and filters bilateral blocks before deriving any labels, count, revision or deadline. At most three approved labels are shown; four or more typists use two labels and the authorised remainder. Duplicate labels remain separate permitted accounts without exposing an identifier. Unusable/contact-like labels use the existing `Room member` fallback. Refreshes with unchanged wording do not rerender or repeatedly announce that wording. Hidden activity cannot renew an unrelated viewer's typing lease or occupancy cursor.

Both `shareRoomPresence` and new explicit `shareRoomTyping` consent are mandatory for publication. V4 account privacy negotiation adds only `shareRoomTyping` while V1–V3 keep their exact historical contracts. Existing visibility consent is retained and typing starts disabled for existing/new accounts, missing records, legacy responses and unavailable states. Non-sharing eligible readers can receive permitted activity. Posting restrictions, active/locked lifecycle, current membership/session/account/owner eligibility and read policies remain canonical; reading alone never grants publication. Typing failures leave normal authorised HTTP messaging available.

Genuine content changes, including paste and IME completion, trigger the first publication. A three-second refresh accompanies continued edits; four seconds of inactivity stops the source. Server expiry is eight seconds and client safety expiry at most ten seconds, shortened by server authority deadlines. Hide, disconnect, send attempt, navigation, disposal and security invalidation clear activity without occupancy disconnect grace. Reconnection, restored drafts, unblocking and renewed consent do not replay old typing; a new edit is required. Sources include account/session/socket/subscription/admission/visibility scope. One source stopping does not clear another legitimate source of the same account.

TS-CHAT-011A keeps this version-1 contract unchanged. Within an account, only currently authorised sources contribute and their latest deadline preserves a legitimate second device. Across permitted accounts, the earliest deadline bounds the entire combined display, including unnamed additional participants. If a replacement is lost, the existing client clears the indicator and its announcement at that deadline; it does not invent remaining names or counts. Expiry queues prompt a fresh authorised replacement without the normal dirty-room coalescing delay.

Projection work shares account deduplication, approved labels and ordering once per room update. Viewer state contains only an exact bounded presentation fingerprint. Indexed bilateral exclusions and a shared recovery-watermark index preserve self filtering, hidden metadata protection and source generations. Four room jobs share bounded processing turns and one event-loop continuation. TS-CHAT-011B lets a finite calculation finish during accepted positive starts/refreshes and coalesces one follow-up. TS-CHAT-011C also preserves progress during explicit stops: the exact activity is withdrawn immediately, and any captured contribution is removed from a lazily reconciled shared account index before a later frame can use it. Remaining devices retain their legitimate maximum; the final device removes its account. A stop followed by a genuine new start belongs to the follow-up rather than reviving an older captured fact. Hiding, source retirement, expiry, cache/policy replacement and security changes still fence unsafe work. Snapshot member/grant/block indexing uses the same work owner, and the existing expiry/coalescing timers remain shared. No new lookup, socket, protocol version, database migration or deployment variable is introduced. See the [011A corrective handover](ts-chat-011a-handover.md), [011B positive-activity evidence](ts-chat-011b-handover.md) and [011C mixed-activity handover](ts-chat-011c-handover.md) for their separate measurements and qualifications.

Apply additive migration `027_chat_room_typing_privacy.sql` before these binaries. It preserves all previous consent values and receipt/email generations, adds default-false typing consent and reuses the minimal durable `presence.preference_changed` invalidation. No activity is stored. Extend an existing restricted realtime role with:

```sql
GRANT SELECT ("shareRoomTyping") ON TABLE public.account_presence_preference TO realtime_service;
```

An existing column-restricted web writer additionally needs only these rights alongside its current preference grants:

```sql
GRANT SELECT ("shareRoomTyping"), INSERT ("shareRoomTyping"), UPDATE ("shareRoomTyping")
  ON TABLE public.account_presence_preference TO web_service;
```

Readiness fails safely without the new SELECT grant. Deploy migration/grants, then realtime, then web. Keep one realtime replica; process-local typing cannot be combined across independent replicas. Rolling back binaries may leave the additive false-default column and stored explicit preference intact; never drop populated privacy data to disable the optional UI. No new infrastructure, dependency or environment variable is required. The [011 handover](ts-chat-011-handover.md) records resource bounds, implementation corrections, executed browser/load results and limitations. `npm run chat:test:typing` uses the same guarded loopback fixture variables as the existing live/occupancy suites and includes controlled3/10/25/50-account workloads.

## Ticket endpoint and rate limiting

`POST /api/realtime/ticket` requires no body. It validates `getAuth().api.getSession({headers: request.headers, query: {disableCookieCache: true}})`, then independently verifies the current PostgreSQL session, user, supported role and ban state. Body-supplied user, session or role fields are never read.

The browser also supplies its currently observed user/session IDs in `X-Realtime-Expected-User` and `X-Realtime-Expected-Session` headers. These are consistency checks, never authentication: a mismatch with the freshly verified cookie session returns 401 before issuance. This prevents an old tab from using cookies changed by another tab to obtain a ticket for an identity it has not yet confirmed.

The browser must call its own web origin with its existing Better Auth cookie. Requests require an `Origin` equal to configured `BETTER_AUTH_URL`; missing/untrusted origins and `Sec-Fetch-Site: cross-site` are rejected. Host/forwarded headers and the realtime CORS allowlist do not establish web authentication trust. No cross-service cookie sharing or permissive CORS is needed.

A successful response is HTTP 200 with only:

```json
{"ticket":"<single-use-random-ticket>","expiresAt":"<ISO-8601 timestamp>"}
```

Every ticket POST response has `Cache-Control: no-store`. Failures use generic 401 (invalid/missing session), 403 (origin, ban or role denied), 429 (issuance allowance exhausted, with `Retry-After`) or 503 (authentication infrastructure unavailable). No internal identifiers, errors, cookies or user records appear in responses.

Tickets contain 32 cryptographically random bytes encoded as 43-character canonical base64url. Only their SHA-256 hashes are persisted. PostgreSQL determines expiry, capped at the earlier of the configured ticket TTL and current session expiry. The plaintext is returned once and must remain in transient memory. Never log it, put it in URLs or persist it in local storage.

Issuance defaults to 30 successful requests per authenticated session per 60-second window. A short transaction locks that session and atomically updates a PostgreSQL counter before storing a ticket, so concurrent requests and consumed tickets cannot bypass the limit. Multiple tabs share the session allowance; separate sessions have independent allowances. Existing Better Auth login limits are unchanged.

Migration 004 adds only `realtime_auth_ticket` and `realtime_ticket_rate_limit`. Both reference `session.id` with cascading deletion. Hash format, required fields and ticket expiry order are constrained, and expiry/session indexes support bounded cleanup and cascading access. Users, sessions and existing role constraints are preserved; earlier migrations are unchanged.

## Socket authentication and shared contracts

Every new namespace connection must supply `socket.handshake.auth.ticket`. The service rejects malformed encoding/length before querying PostgreSQL, and rejects query-string tickets, unknown, expired or previously consumed tickets, invalid sessions/users, active bans and unsupported roles. Authentication completes before connection handlers run and has a bounded deadline. No environment switch bypasses authentication.

One `DELETE ... RETURNING` operation atomically consumes a matching unexpired ticket and resolves its current session/user. Fresh database time is rechecked after any row-lock wait. Simultaneous attempts cannot authenticate twice. Expired bans are treated as inactive, consistently with Better Auth; permanent or unexpired bans are denied.

The server assigns only `userId`, `sessionId`, `role`, `sessionExpiresAt` and `authenticatedAt` to `socket.data`, from trusted database information. Supported roles are `admin`, `student`, `tutor`, `parent_guardian`. No email, name, session token, password, OAuth credential or ticket is retained there. Handshake auth is cleared; extra client claims cannot override identity. `socket.data` is never emitted to the client.

`shared/realtime` defines `ClientToServerEvents`, `ServerToClientEvents`, `InterServerEvents`, `SocketData`, acknowledgement types and authentication error codes. The system liveness event remains:

```text
authenticated client -> system:ping(acknowledge)
server -> acknowledge({success: true, timestamp: Date.now()})
```

The acknowledgement contains no private information. No client-controlled room subscriptions or broadcasts exist. Production messaging events are listed below. TS-RT-009 additionally accepts strict `conversation:typing-start` and `conversation:typing-stop` payloads containing only `{version:1,conversationId}`; see [ephemeral typing](#ephemeral-typing-indicators). TS-RT-010 adds the narrow [presence subscription, activity and visibility contracts](#optional-online-presence). Lesson events remain outside the implemented contract.

Restricted origins are checked for handshakes, subsequent HTTP polling requests and WebSocket upgrades, including existing transport sessions. Missing Origin is rejected for Socket.IO, including non-browser clients. CORS alone does not protect WebSockets; an allowed Origin alone does not authenticate a member. `/health` and `/ready` require neither Origin nor authentication.

The standard `/socket.io/` path, both transports, polling-to-WebSocket upgrades, 16 KiB incoming limit, 25-second heartbeat interval, 20-second heartbeat timeout and 10-second namespace/upgrade limits are retained. This is not an attachment, image or video upload service.

## Authenticated rooms and connection management

Room assignment runs after ticket authentication and uses only validated `socket.data`. The namespace middleware prepares the user and session rooms before accepting the connection. The synchronous connection handler then registers session monitoring and the permitted handlers before marking the socket ready for internal delivery. An event sent immediately after the client receives its connection acknowledgement can therefore reach its registered handler. Connections that expire, disconnect, fail room setup or encounter shutdown during preparation are rolled back and cannot receive private delivery.

| Identity | Meaning |
| --- | --- |
| User ID | One TutorSeekers member, shared across their tabs, devices and authenticated sessions |
| Session ID | One Better Auth session; several browser tabs may share it |
| Socket ID | One current Socket.IO connection; a reconnect receives a new socket identity |
| User room | `user:<trusted-user-id>`, containing that user's ready connections across sessions |
| Session room | `session:<trusted-session-id>`, containing the ready tabs/connections for one session |

`getUserRoom` and `getSessionRoom` generate deterministic names with distinct prefixes. Identifiers are preserved exactly, without case folding, trimming or encoding that can merge distinct values. Empty, oversized, whitespace-containing or control-character identifiers are rejected. Room names use the database IDs, never an email, display name, session token or client claim. Socket.IO's own socket-ID room remains intact. Internal room names and connection counts are not sent to browsers.

The server's `.connections` service reuses the local Socket.IO adapter's room-to-socket relationships. It does not maintain another complete socket/user/session registry. Small lifecycle state tracks readiness and pending initialization, while the existing monitor owns its authentication-validation and expiry entries. Room membership is ephemeral process memory and is never written to PostgreSQL; counts and delivery do not issue per-socket database queries. Registration, removal and repeated disconnect calls are idempotent. The following APIs are internal, never public HTTP or client events:

| Operation | Purpose |
| --- | --- |
| `hasUserConnections(userId)` / `getUserConnectionCount(userId)` | Inspect eligible connections for one user in this process |
| `hasSessionConnections(sessionId)` / `getSessionConnectionCount(sessionId)` | Inspect one session's eligible local connections |
| `emitToUser(userId, event, ...args)` | Attempt typed private delivery to all eligible connections for one user |
| `emitToSession(sessionId, event, ...args)` | Attempt typed private delivery to one session without reaching the user's other sessions |
| `disconnectSocket(socketId, reason)` | Disconnect one current socket |
| `disconnectSession(sessionId, reason)` | Disconnect a session's tabs while preserving other valid sessions |
| `disconnectUser(userId, reason)` | Disconnect that user's connections across all sessions/devices |

Delivery and counts look up the target room's members, not every connection on the server. Each recipient must still be connected, fully initialized, consistent with its trusted identity and inside the monitor's last verified expiry. The check happens at delivery time, even if the expiry timer has not run because the event loop was busy. Expired or invalid connections are cleaned up instead of receiving the event. Each eligible socket is attempted once per call, even though it also has its socket-ID, user and session memberships. There is no combined-target broadcast API.

No-target delivery returns zero without retaining a payload or throwing. The numeric delivery result counts local attempts, not delivery guarantees or received client acknowledgements. This service does not queue undelivered events or persist notifications. Future business operations must authorize their current application data before asking for delivery: membership is a routing primitive, not business authorization.

The production `ServerToClientEvents` map contains the fixed messaging and typing contracts below. Tests retain their own additional event maps. A conceptual server-side example with a **test-only** contract is:

```ts
interface ExampleEvents {
  "example:private": (payload: { text: string }) => void;
}

const service = createRealtimeServer<ExampleEvents>(config, logger, { store });
// Future business code must authorize the operation before this call.
const attempted = service.connections.emitToUser(userId, "example:private", { text: "test-only" });
service.connections.emitToSession(sessionId, "example:private", { text: "test-only" });
service.connections.disconnectSession(sessionId, "session_revoked");
```

These methods disconnect transports; they do not mutate Better Auth sessions or database users. Durable sign-out, bans or account revocation must first happen in Better Auth/PostgreSQL. Migration 005 then signals committed changes automatically; handlers compare authoritative state before invalidating transports. Otherwise a still-valid session may obtain a fresh ticket and reconnect.

Targeted disconnection cancels matching pending room initialization as well as ready connections. If it overlaps an earlier ticket-redemption query, authentication revalidates the resulting session before acceptance within the existing timeout. This uses one process-local operation counter, not retained user/session tombstones. Database invalidation handlers also use the manager's targeted validation operations; periodic validation remains the fallback if a signal is missed.

Clients have no arbitrary room join/leave/subscribe/broadcast/disconnect-user handlers, generic emit endpoint, room inspector, or member/count enumeration endpoint. The presence subscription accepts bounded conversation identifiers and derives its audience from current server policy. Spoofed user IDs, session IDs, roles and room names cannot influence membership. Multiple tabs and devices remain supported without evicting earlier connections. Local connection counts describe this single realtime process; a live transport alone does not establish the separate opt-in product presence status or availability for a lesson.

## Browser provider and hooks

`src/app/layout.tsx` remains a Server Component, retaining its fonts, metadata and layout. It places the client `RealtimeProvider` around the existing application content so client navigation does not recreate the connection. Anonymous pages render normally without a ticket request or transport. A confirmed Better Auth session starts one owned Socket.IO connection per tab; there is no application-global socket created during module import or server rendering. React Strict Mode setup/cleanup is idempotent, and unmounting closes transport, browser listeners, pending work and retry timers.

The provider uses Better Auth's existing `useSession()` state. A background session refresh preserves a healthy connection when the user/session IDs are unchanged; a renewed expiry updates its deadline. Logout, expiry, confirmed invalid authentication or an identity change cancels pending ticket/session requests, clears retries and removes the old transport and event subscriptions. A temporary session-fetch error preserves a healthy connection and requires authoritative revalidation before establishing another one. Account/session changes advance an internal scope, so a late ticket response, connect acknowledgement, retry callback or private event from the previous scope cannot reach the new account. The new identity obtains its own ticket. The browser does not choose rooms or send user/session/role claims as authentication.

The typed public hooks are:

| Hook | Contract |
| --- | --- |
| `useRealtime()` | Minimal `{isConnected, reconnect}` facade; no socket, ticket, session identifier or generic emit API |
| `useRealtimeStatus()` | Read-only connection snapshot, including status and connection/retry flags; no visible UI is added |
| `useRealtimeEvent(event, callback)` | Typed server-event subscription with the latest committed callback, exact listener cleanup and account-scope isolation |

Use these hooks only beneath `RealtimeProvider`. `reconnect()` requests recovery; it does not bypass an active rate-limit deadline. The controller stays outside React rendering, while `useSyncExternalStore` gives consumers consistent snapshots. Components using `useRealtime()` only observe the connected flag, rather than rerendering for every retry-state change. React context never exposes a mutable raw Socket.IO client or handshake data.

`ServerToClientEvents` permits these typed notifications consumed through `useRealtimeEvent`:

| Event | Fixed payload fields | Audience |
| --- | --- | --- |
| `message:unread-count-changed` | `{version:1}` | Eligible incoming recipients, or the member whose own read/access state changed |
| `message:created` | `{version:1,conversationId,messageId,sequence}` | Current authorized conversation members, including the sender's other sessions |
| `conversation:read-position-changed` | `{version:1,conversationId,sequence}` | The reader's own authenticated sessions only |
| `conversation:changed` | `{version:1,conversationId}` | The personal archive owner's sessions; `conversationId:null` for bounded exceptional access/recovery reconciliation |
| `conversation:typing-changed` | `{version:1,conversationId,participantId,isTyping,sequence}` | Current communicating participants other than the sender's account; ephemeral, never durable recovery |

Conversation/message identifiers are UUIDs and sequences are exact positive signed-int64 decimal strings. Exact runtime validators for the three new conversation/message events reject unknown versions, extra fields and malformed identifiers before consumers act. The existing unread producer emits the fixed `{version:1}` literal and its consumer checks the version. These notifications contain no body, subject, name, email, auth material, unread count or another participant's read position. Test-only event maps remain separate; no unrestricted event name, browser-controlled room, generic emit hook or new socket is introduced.

Each connection attempt posts to the same-origin `/api/realtime/ticket` with `credentials: "same-origin"`, `cache: "no-store"`, an abort signal and no request body. The ticket remains only in transient memory and is passed in `auth: {ticket}` to a new connection; automatic Socket.IO reconnection is disabled. The client rechecks the authoritative Better Auth session before accepting an attempt, closes stale generations and clears handshake auth after use. Plaintext tickets never enter React state/context, URL parameters, logs, local/session storage, IndexedDB or persistence caches.

Retries use capped exponential backoff: nominal delays of 1, 2, 4, 8, 16 and 30 seconds, with equal jitter between half and all of that delay. Ten seconds of stable connection resets backoff. HTTP 429 honors `Retry-After` seconds or HTTP date; a missing/invalid value uses a conservative one-minute delay. HTTP 401 triggers a fresh Better Auth session check; a confirmed invalid session stops connection attempts. HTTP 403 stops the denied attempt, and temporary ticket/authentication/service failures back off without blocking the site. Socket authentication failures discard the attempted ticket. Generic server disconnects revalidate authentication before reconnecting, since the server may have revoked the session.

Offline transitions cancel pending connection work. Online, visibility and page lifecycle events resume eligible recovery without polling for connectivity continuously or reconnecting a healthy socket merely because the window gained focus. Closing/replacing a page tears down its owned connection. A tab's connection does not represent product presence or prove that the member is actively viewing it.

Final shared-port retirement clears handshake authentication, closes its dedicated public Engine.IO engine, then performs logical Socket.IO disconnection and listener cleanup. Each port owns a separate connection (`forceNew:true`, `multiplex:false`). This ordering avoids adding a namespace DISCONNECT data frame after an offline hint, where that newly queued frame can hold native WebSocket closure behind undeliverable data. Local logical disposal is distinct from observed server transport closure: the [actual SDK wire regression](../tests/realtime-client-retirement-wire.test.ts) and authenticated offline browser checks verify both. The measured immediate-retirement control uses a completed WebSocket upgrade and initially empty buffer; it does not guarantee immediate server closure for arbitrary existing buffers or polling transitions. See [TS-015D-07](ts-chat-015d-handover.md#shared-transport-investigation) for the retained failure, controlled probes and corrected browser evidence.

Both existing sign-out controls suspend their realtime connection before calling Better Auth, abort in-flight work and notify sibling tabs with a nonsensitive invalidation signal. No credentials or tickets are shared between tabs. Successful sign-out leaves the old connection closed; failed sign-out retains the existing error message and only reconnects after authoritative revalidation confirms a still-valid session. Sign-in and Google connection flows retain their existing behavior. Better Auth's session synchronization and fresh session checks also cover changes made in another tab; separate browser profiles/devices keep their independent sessions.

Socket delivery is ephemeral. Reconnect obtains a fresh ticket; TS-RT-008 independently recovers missed durable messaging changes through the recipient journal and authorised HTTP snapshots. Typing is excluded from that journal and expires across disconnection or process restart. PostgreSQL remains the source of truth for messages and permissions.

## Live unread counts

`UnreadMessageCountProvider` sits inside the existing `RealtimeProvider` and owns shared account/session-scoped state per tab. `useUnreadMessageCount()` exposes exact totals, status/loading flags and a stable coalesced `refresh()` callback. It uses the browser-safe messaging client and `GET /api/messaging/unread-count`, preserving same-origin cookies, expected identity headers, no-store responses, runtime validation and bounded cancellation. Anonymous or pending sessions make no count requests. Client navigation reuses this provider and its existing socket; the root layout remains a Server Component.

Routine authentication signals reuse Better Auth's existing session lifecycle without starting redundant independent session checks. Suspended recovery still confirms authoritative authentication, coalesces concurrent checks and avoids a second refetch for an unchanged identity. Authentication limits remain unchanged.

The flow is: an authorized message/read transaction commits → PostgreSQL delivers `message.created`/`message.read` → the existing listener/dispatcher validates the envelope → a minimal-column query validates current records and access → eligible user rooms receive `message:unread-count-changed` → each affected tab refetches its authoritative total. The browser signal contains no count, subject, body, sender name, recipient address, room identifier or read cursor.

For `message.created`, one set-based query verifies the actual message belongs to the referenced conversation, then resolves protected identities to Better Auth user IDs. It reuses central conversation-access SQL, excludes inaccessible/removed/restricted/deleted accounts and includes an eligible supervising guardian. Unread-count invalidation excludes the sender; live `message:created` includes eligible sender connections. For `message.read`, the current participant and committed cursor must validate the advancement; only the reader's own user room is invalidated, including their other authenticated sessions. Delayed events safely refetch current state without exposing read progress to other members.

The controller coalesces invalidations for 200 ms with a 1,000 ms maximum wait and minimum 1,000 ms request interval. It allows one active request and a dirty trailing refresh, not an unbounded event queue or browser arithmetic. Counts can rise or fall and remain exact decimal strings. Authentication, connection/reconnection, online/appropriate visibility recovery and successful local reads trigger reconciliation. Local reads use this same refresh path without realtime. Sign-out and identity changes cancel requests/timers, clear private state and reject old responses.

Zero renders a subtle 0; 1–99 renders the exact value; 100+ renders 99+ while the accessible name retains the full authoritative total, including values beyond JavaScript's safe-integer range. Unknown displays a neutral ellipsis and unavailable label instead of a false zero. A temporary refresh/error retains a confirmed total only while its identity remains valid. HTTP 401 clears private state and revalidates Better Auth; 403 clears unauthorized counts without signing out a valid account. HTTP 429 respects `Retry-After`; transient failures use finite bounded retries rather than continuous polling or global error UI. Counts and private timing/error state are never stored in local/session storage.

All valid tabs/devices receive the same targeted signal but each tab owns its own count request and socket. Normal message processing performs one bounded recipient lookup, not a query per socket; affected tabs perform coalesced aggregate requests. Unread refresh has its own 600/member/minute allowance while ordinary browsing remains 180. Migration 008 extends the existing rate table to seven fixed actions; it stores no unread counts and adds no table. Apply pending migrations before serving the updated web API.

Migration 009 adds focused transactional access-change notifications for messaging eligibility, membership and supervision changes using the existing `user.access_changed` signal. Affected application user IDs are resolved from protected identities; valid authenticated sessions reconcile counts without gaining access or requiring sign-out. No eligibility policies, new event types or cached counts are introduced. Existing role/ban/session invalidation stays in place. Apply all pending migrations before serving the updated application.

After successful listener subscription/recovery and authoritative session reconciliation, the server invalidates each unique trusted connected user in yielding batches of 100. This exceptional bounded recovery repairs unknown missed changes even when sockets stayed connected; normal messages target only affected users. It now also sends `conversation:changed` with a null conversation so mounted workspaces reconcile current summaries and selected history. Service restart and online recovery use the same current-state principle without page reload. General replay remains TS-RT-008.

For local verification, create the fictional accounts using the guarded setup in [messaging.md](messaging.md#explicit-local-demonstration-accounts). Keep Alex on Dashboard in one browser profile and Rowan in another; a Rowan reply updates Alex's badge without refreshing Dashboard. Open the conversation in both profiles and exchange replies without refresh. Reading/archiving in one Alex tab updates the other valid tabs/devices. Scroll older before a reply to verify the stable position and New messages control. Stop/restart realtime to verify current-state reconciliation; HTTP sending/manual refresh and local read refresh continue working during the outage.

The automated live harness reserves both loopback ports and starts the actual services itself. Run browser commands sequentially, using a separate approved disposable database rather than normal `DATABASE_URL`:

```powershell
$env:NEXT_PUBLIC_REALTIME_URL = 'http://127.0.0.1:3001'
npm run build
$env:MESSAGING_BROWSER_WEB_URL = 'http://localhost:3000'
$env:MESSAGING_BROWSER_REALTIME_URL = 'http://127.0.0.1:3001'
# Set MESSAGING_TEST_DATABASE_URL privately to the guarded disposable database.
npm run messaging:test:browser # HTTP/local-read fallback, without realtime
npm run messaging:test:live    # Actual Socket.IO + PostgreSQL + Next.js
```

The live harness creates/drops only its random test schema, uses independent supported logins, retains only aggregate operational counters, and saves fictional navbar/workspace screenshots under ignored `dist/messaging-live-browser/screenshots/`. It preserves the badge/auth/outage checks and adds bidirectional/new conversations, HTTP/socket ordering, previews/search/order, multiline drafts/carets, older anchors, personal read/archive sync, guardian revocation and five widths. Synthetic 10/25-message and multi-conversation bursts record request counts, elapsed convergence, sequence ordering and duplicate checks under `dist/messaging-live-browser/performance.json`, without brittle timing assertions. No passwords, cookies, tickets, private network traces or response-body artifacts are captured. Large/burst fixtures use the authenticated server repository without relaxing public HTTP limits. See [live conversation behavior](messaging.md#live-conversation-updates) and the [TS-RT-007 handover](ts-rt-007-handover.md).

## Authentication errors and browser responses

Rejected namespace connections receive `connect_error`; `error.data.code` is a shared machine-readable code. Messages remain generic.

| Code | Browser response |
| --- | --- |
| `AUTH_REQUIRED` | Obtain a ticket from the web app; if its endpoint returns 401, request sign-in. |
| `AUTH_INVALID` | Discard the ticket and obtain a fresh one before a new attempt; never retry a consumed ticket. |
| `AUTH_UNAVAILABLE` | Back off and retry the web/service flow with a new ticket when infrastructure recovers. |
| `SESSION_REVOKED` | Reserved shared sign-in-required classification for session-management/client work; monitored sockets currently receive a server disconnect rather than a new private event. |

The browser requests a fresh ticket before **every** new Socket.IO connection attempt, including reconnection. It never asks automatic reconnect to reuse the original `auth.ticket`. Tickets expire only for establishment; an accepted connection is governed by its verified session rather than its consumed ticket lifetime.

## Session monitoring, revocation and outages

One process-wide scheduler deduplicates active session IDs and checks batches of at most 100. It does not run database checks when no sockets are connected, retain disconnected sockets or overlap validation sweeps. Another shared deadline timer enforces the earliest known verified expiry, including while a database check is pending. There is no database timer per socket.

TS-RT-003 replaces repeated whole-collection expiry scans with an indexed minimum heap: one entry per monitored socket, efficient removal/update and constant-time access to the next deadline. Registration, individual removal and renewal updates are `O(log n)`; the former scheduler scanned `O(n)` and recreated a timer on every connection change, causing `O(n²)` bursts. The expiry timer is retained when the earliest deadline is unchanged. Bulk expiry, disconnection and outage cleanup batch timer scheduling so they do not rebuild thousands of timers or repeatedly scan unrelated connections. Entries are removed eagerly; there is no unbounded lazy-entry accumulation.

Validation snapshots identify the exact monitored connection generation at query start. A late response cannot overwrite a newer connection's state after disconnect/reconnect or reuse. Renewals update the indexed deadline only for still-current, unexpired connections. The scheduler retains one expiry timer and one validation timer, and shutdown removes listeners, entries and timers. Deterministic tests cover ordering, equal deadlines, remove/re-add races, timer rearming, bulk work and bounded memory. See [the before/after benchmark and reproduction instructions](realtime-benchmark.md); its synthetic timings do not measure production server capacity.

A missing/expired session, deleted user, active ban, changed user identity or changed role disconnects affected sockets. Renewing a still-valid Better Auth session updates the trusted expiry after successful validation; role changes require reconnection with fresh identity. If renewal is not verified before the previous known deadline, the socket is disconnected and needs a fresh ticket. Two tabs sharing a session are checked together. Other sessions for the same user remain independent unless that user's account changes.

Committed session deletion and account access updates normally trigger prompt targeted validation through database notifications. This has no hard delivery-time guarantee: notifications can be lost during disconnection or processing overload. Periodic validation remains the fallback, with a default interval of 60 seconds **after the previous sweep finishes**. Its conservative budget includes that interval plus two sweeps of bounded database work. For `B = ceil(active unique sessions / 100)`, acquisition/query budgets and initialization work are about `2 * B * 6.2` seconds by default, apart from event-loop scheduling. Known session expiry remains an earlier hard deadline and is never extended by a pending or failed check. Database-relative lifetimes are conservatively anchored to the beginning of the server query, so initial clock skew/query latency cannot extend trust.

On the first authoritative validation query failure, **all** tracked sockets are disconnected immediately; there is no outage grace period that indefinitely trusts cached sessions. An outage is detected by the next validation, not instantly when the database fails. New authentication fails closed with `AUTH_UNAVAILABLE`. A recovered client must obtain a new ticket. A notification-listener-only interruption changes readiness but does not itself disconnect healthy authenticated sockets while ordinary validation remains available. Future privileged operations still need their own authorization checks.

One cleanup scheduler runs after each previous cleanup completes, normally every 60 seconds. It deletes at most 500 expired ticket rows and 500 expired rate-window rows per run using expiry indexes and rechecks, without scanning the full table on every authentication. Cleanup does not overlap or create a timer per ticket; failures are logged generically and retried on the next run. Session deletion cascades outstanding tickets and rate state immediately.

## PostgreSQL notifications

The static channel is `tutorseekers_realtime`. One dedicated `pg.Client` per realtime process subscribes to it; adding browser connections does not add database listeners. The existing bounded authentication pool continues to handle ordinary SQL. `REALTIME_LISTENER_DATABASE_URL` optionally selects a direct or session-preserving connection; otherwise the listener uses `DATABASE_URL`. Both must address the same application database and cluster. Configuration checks matching database names and rejects contradictory database query overrides, but cannot prove that different hostnames identify the same cluster. Transaction pooling cannot retain a `LISTEN` subscription on one backend session. No public PostgreSQL environment variable is added.

```mermaid
sequenceDiagram
    participant Web as Trusted Next.js server logic
    participant DB as PostgreSQL
    participant Listener as Dedicated pg Client
    participant Dispatcher as Validated dispatcher / handlers
    participant Monitor as Connection manager / session monitor
    participant Browser as Authenticated Socket.IO tabs
    Web->>DB: BEGIN; persist authorized state change
    Web->>DB: pg_notify(channel, minimal event) using same transaction client
    Note over DB: Existing access/session mutations use migration 005 triggers instead
    Web->>DB: COMMIT
    DB-->>Listener: Committed notification
    Listener->>Dispatcher: Validate channel, byte limit and exact envelope
    Dispatcher->>Monitor: Revalidate affected local session(s)
    Monitor->>DB: Read current session, role, ban and expiry
    DB-->>Monitor: Authoritative state
    Monitor-->>Browser: Disconnect revoked or stale identities only
    Note over Dispatcher,Browser: Messaging signals separately send minimal unread invalidations
```

PostgreSQL registers `LISTEN` for a database session and removes that registration when the session ends. The service completes `LISTEN` before inspecting current authenticated state, following PostgreSQL's documented subscription/reconciliation order. [PostgreSQL LISTEN](https://www.postgresql.org/docs/17/sql-listen.html)

The internal database contract is separate from `ServerToClientEvents`. Version 1 permits exactly nine shapes:

```ts
type DatabaseRealtimeEvent =
  | { version: 1; eventId: string; type: "session.revoked";
      occurredAt: string; sessionId: string }
  | { version: 1; eventId: string; type: "user.access_changed";
      occurredAt: string; userId: string }
  | { version: 1; eventId: string; type: "message.created";
      occurredAt: string; conversationId: string; messageId: string }
  | { version: 1; eventId: string; type: "message.read";
      occurredAt: string; conversationId: string; userId: string;
      sequence: string }
  | { version: 1; eventId: string; type: "conversation.archive_changed";
      occurredAt: string; conversationId: string; userId: string }
  | { version: 1; eventId: string; type: "conversation.capabilities_changed";
      occurredAt: string; conversationId: string }
  | { version: 1; eventId: string; type: "presence.preference_changed";
      occurredAt: string; userId: string }
  | { version: 1; eventId: string; type: "receipts.preference_changed";
      occurredAt: string; userId: string }
  | { version: 1; eventId: string; type: "message.receipts_changed";
      occurredAt: string; conversationId: string; userId: string };
```

Runtime validation requires a UUID event ID, canonical UTC ISO timestamp with millisecond precision, a supported type/version, exact permitted keys and opaque internal identifiers of at most 512 characters without whitespace/control characters. Messaging conversation/message IDs must be UUIDs; a read sequence is an exact nonnegative decimal string within the signed-int64 range, never a JavaScript number. The publisher and parser both enforce a 2,048-byte UTF-8 envelope limit. Arrays, extra fields, tokens, subjects, message bodies, arbitrary room/event names, unsupported versions/types and malformed payloads are rejected. Invalid input never selects executable code or reaches a browser. Only sanitized rejection categories and bounded operational counters are retained; raw payloads and identifiers are not logged.

`shared/server/realtime-event-publisher.ts` is Node-only. `publishRealtimeEvent(client, input)` creates a UUID and timestamp when omitted, validates the complete event, and executes parameterized `SELECT pg_catalog.pg_notify($1, $2)` on the supplied query client. It creates no pool, starts no transaction and never commits or rolls back its caller's work. Validation and SQL errors propagate so the caller can roll back.

This illustrative server operation expires an authorized session without deleting its row; session expiry updates do not also have a notification trigger:

```ts
// Example import from a server module under src/lib/:
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher";

const client = await pool.connect();
try {
  await client.query("BEGIN");
  // Authorize this operation before entering the transaction.
  await client.query(
    'UPDATE "session" SET "expiresAt"=CURRENT_TIMESTAMP WHERE id=$1',
    [sessionId],
  );
  await publishRealtimeEvent(client, { type: "session.revoked", sessionId });
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
}
```

Choose the import path appropriate to the server module; this utility must not be imported by a Client Component. `DELETE FROM session` and updates to user access fields already publish through triggers: do not publish the same change again in application code. Notifications are delivered after the surrounding transaction commits, and a rollback emits nothing. Identical payloads within one transaction can be coalesced; this mechanism provides no durable history or replay while the subscriber is disconnected. [PostgreSQL NOTIFY](https://www.postgresql.org/docs/17/sql-notify.html)

Migration `005_realtime_notifications.sql` adds `AFTER DELETE` session invalidation and an `AFTER UPDATE` user trigger guarded by `IS DISTINCT FROM` on `role`, `banned` and `banExpires`. It preserves existing data and applied migrations. User deletion already cascades session deletion, so each affected session signals its own invalidation without a second redundant user-level event. Names, images, session metadata and ordinary renewal do not emit access events. The trigger functions use invoker privileges, a fixed `pg_catalog` search path and qualified built-ins, with no `SECURITY DEFINER`. A defensive byte guard prevents oversized legacy identifiers from blocking existing authentication mutations; connections with invalid/oversized identifiers cannot become trusted application connections.

The dispatcher exhaustively selects the six allowlisted event types. Access handlers revalidate affected local sessions against current PostgreSQL state; a fabricated or delayed revocation never disconnects a valid identity. Targeted/recovery sweeps share bounded work and generation checks. Messaging handlers validate the saved message/current reader/authorized archive owner before sending the typed signals above. Created-message delivery includes authorized senders, while incoming unread invalidation excludes them. Read positions and archive changes are sent only to the affected member's user room. Summary HTTP responses supply current archive/reply flags, so a delayed event cannot apply an old boolean. The web repository publishes message/read/archive signals inside the authorized transaction; rollback and idempotent/no-change retries produce no duplicate logical signal.

Migration `010_messaging_reply_permission_notifications.sql` adds two narrow transactional triggers: direct-pair block insertion/deletion and active/closed conversation transitions. They emit only `conversation.capabilities_changed` plus the conversation UUID. An indexed membership lookup identifies the changed direct pair's conversations, and the handler resolves at most three currently authorized readable application users per conversation. Existing user rooms receive the existing `conversation:changed` signal; browser HTTP supplies authoritative `canReply`. This signal neither clears historically authorized content nor broadcasts block details or needless unread invalidations. Existing migration 009 continues to handle supervised blocks, guardian changes and restricted-access transitions.

Readiness requires enabled `messaging_block_reply_permission_changed` and `messaging_conversation_reply_permission_changed` triggers in addition to existing prerequisites. Apply pending migration 010 using the ordinary web pre-deploy runner before deploying the updated realtime service; then verify `/ready` and deploy the web update. No production tables/data are reset. To roll back binaries, retain the additive schema unless removal is needed; if retiring 010, coordinate a compatible older realtime binary and a reviewed forward migration removing only those two triggers and `messaging_notify_reply_permission_changed()`. Do not rewrite applied migrations or delete conversations, blocks, archives, cursors or guardian relationships. The current binary intentionally fails readiness if its required triggers are removed.

TS-RT-007B migration `011_messaging_read_access_generations.sql` records a content-free nonnegative bigint generation on each conversation participant. Targeted transactional triggers advance affected participants only when the canonical read policy denies access; rapid restoration does not decrement it. The next authoritative revalidation uses this durable evidence for local draft disposal after missed NOTIFY delivery or offline gaps, without storing drafts or event history. Direct blocks, personal archives and active/closed transitions retain historically readable access and do not advance the generation. Two ownership guards reject moving an existing profile or block key around the targeted tracking rules; normal profile edits and block insert/delete remain supported.

The existing workspace coordinator revalidates at most 20 retained draft identifiers through `POST /api/messaging/draft-access` after access signals and reconnect. It uses the existing scheduling, finite retries, cancellation and `Retry-After` handling. Requests contain no draft content; replies contain only the requested UUID, current readability and authorized generation or `false/null`. Newer entry revisions fence old responses; denial or a generation mismatch permanently discards the affected body and submission key. Pending checks hide the draft and prevent submission, while temporary failures preserve it in memory. Ordinary message/read events, searching and paging do not initiate bulk draft checks. Socket contracts and realtime grants remain unchanged.

TS-RT-007C isolates this draft work from conversation access/history reconciliation. Two fixed operation lanes share one wake timer, with at most one callback per lane and independent retry deadlines. An outstanding draft response, draft 429/503 or exhausted draft retry cannot block an eligible selected summary. Conversation work starts before draft work when both are due; each lane preserves newer pending invalidations and its own finite retry budget. Existing client rate buckets still govern shared endpoints, so the correction does not bypass browse, send or unread allowances. Inbox-list and unread single-flight scopes remain independent of this coordinator bound.

An own selected-access check that fails temporarily or remains unresolved for 750 ms protects private DOM behind **Checking conversation access…** without deleting authorized memory state. A fresh authorized result restores history, scroll and draft state; confirmed denial clears private content and selection immediately, independently of draft availability. Ordinary messages and unrelated targeted events do not mask selected history. No socket payload, database migration, grant, dependency, environment variable or Railway service changes. See the [TS-RT-007C handover](ts-rt-007c-handover.md) for the original 15-second retry reproduction and standalone browser lifecycle investigation.

Apply 011 before either updated web or realtime binary. Readiness checks the participant column metadata, seven generation triggers and two ownership guards in addition to existing requirements, without selecting the generation through the restricted realtime principal. Keep the additive schema on binary rollback; removing it requires a reviewed forward migration and compatible binaries because current readiness intentionally fails without these prerequisites. Do not reset data or remove participant records. Future read-policy changes must add a migration updating the canonical tracking-policy snapshot and parity tests, so durable generation tracking continues to match HTTP authorization. See the [TS-RT-007B report](ts-rt-007b-handover.md) for validation and operational evidence.

Event processing has configurable bounded concurrency and a bounded waiting queue. Pending work for the same target coalesces; a new invalidation during running work schedules a fresh follow-up. Saturation or a handler failure produces a rate-limited generic warning and requests a coalesced authoritative reconciliation. Reconciliation failure is contained and does not recursively start an immediate retry loop; periodic validation remains the fallback. No unbounded processed-event-ID history is retained. This is best-effort invalidation, not a claim of guaranteed per-event delivery.

The dedicated listener owns connection/retry/heartbeat resources. It handles `error`, `end`, connect/subscription failures and a bounded low-cost `SELECT 1` liveness check every 30 seconds; this checks the transport rather than polling application events. Native TCP keepalive is also enabled. A failed client is disposed before replacement, and each new connection reissues `LISTEN`. Retries use equal-jitter exponential delays with nominal 1/2/4/8/16 seconds and the configured maximum, normally 30 seconds; stable success resets retry state. [node-postgres Client API](https://node-postgres.com/apis/client)

After initial subscription and every recovery, the service requests a fresh bounded reconciliation of active sessions. Overlapping requests are serialized/coalesced, with follow-up work retained. This repairs access changes missed during interruption; ordinary periodic validation is still active. Listener loss promptly changes `/ready` to 503 even if an authentication readiness result was cached, while `/health` remains 200 and healthy sockets remain active until authoritative validation says otherwise. Shutdown stops event admission/retries, closes the dedicated client and drains or cancels work within the existing global deadline before releasing the authentication pool.

To add an approved future event, extend the internal discriminated union and exact-key validator, add a typed trusted handler, retrieve current authorized business state, and use `emitToUser`/`emitToSession` with an approved shared browser event contract. The browser can then use `useRealtimeEvent`. Never forward the internal envelope or accept its strings as room names/browser event names. The server construction API accepts explicit trusted handler/listener injection for tests; no environment flag or HTTP endpoint bypasses authentication.

Live navbar totals and conversation state use minimal invalidations and authorized HTTP refetching; events never increment counts or insert untrusted bodies. The mounted workspace coalesces summary refreshes and incremental selected-history reads, preserving drafts and older-history anchors. TS-RT-007A keeps selected-summary ownership independent from obsolete inbox filters, so an unrelated search/folder cannot cancel an authoritative permission check or lose its pending history work. Confirmed loss clears private data and the selected URL; reply-only denial preserves readable history and never retries a forbidden draft. Notifications may be missed during outages or overload. TS-RT-008 adds a content-free durable recipient journal and bounded HTTP reconciliation of current state, without claiming public delivery receipts or adding a broker.

## Database permissions

Use [runtime role provisioning](database-role-provisioning.md) for separate web and realtime logins. Keep migration credentials on the migration service. The following reference shows realtime dependencies. The utility uses individual column grants even for complete projections, so avoid layering these historical examples over its plan.

```sql
GRANT CONNECT ON DATABASE tutorseekers TO realtime_service;
GRANT USAGE ON SCHEMA public TO realtime_service;
GRANT SELECT ("id", "role", "banned", "banExpires")
  ON TABLE public."user" TO realtime_service;
GRANT SELECT ("id", "userId", "expiresAt")
  ON TABLE public."session" TO realtime_service;
GRANT SELECT ("ticketHash", "sessionId", "expiresAt"), DELETE
  ON TABLE public.realtime_auth_ticket TO realtime_service;
GRANT SELECT ("sessionId", "windowExpiresAt"), DELETE
  ON TABLE public.realtime_ticket_rate_limit TO realtime_service;
GRANT SELECT ("id", "conversationId", "senderIdentityId", "sequence")
  ON TABLE public.message TO realtime_service;
GRANT SELECT ("id", "status", "conversationType", "createdByIdentityId", "receiptPolicyGeneration")
  ON TABLE public.conversation TO realtime_service;
GRANT SELECT ("conversationId", "identityId", "participantType", "status", "leftAt", "lastReadSequence")
  ON TABLE public.conversation_participant TO realtime_service;
GRANT SELECT ("id", "userId") ON TABLE public.messaging_identity TO realtime_service;
GRANT SELECT ("userId", "ageCategory", "tutorVerificationStatus", "messagingStatus")
  ON TABLE public.messaging_profile TO realtime_service;
GRANT SELECT ("guardianIdentityId", "studentIdentityId", "status", "verifiedAt", "revokedAt")
  ON TABLE public.guardian_student TO realtime_service;
GRANT SELECT ("blockerIdentityId", "blockedIdentityId")
  ON TABLE public.user_block TO realtime_service;
-- Migrations 013/014: preference metadata only; presence activity is never written.
GRANT SELECT ("userId", "shareOnlinePresence", "sendReadReceipts", version)
  ON TABLE public.account_presence_preference TO realtime_service;
-- Migration 026 / TS-CHAT-010: explicitly consented room projection only.
GRANT SELECT (name) ON TABLE public."user" TO realtime_service;
GRANT SELECT ("shareRoomPresence")
  ON TABLE public.account_presence_preference TO realtime_service;
-- Migration 027 / TS-CHAT-011: separate default-off room typing consent.
GRANT SELECT ("shareRoomTyping")
  ON TABLE public.account_presence_preference TO realtime_service;
-- Migration 014: delivery evidence needed for current recipient validation.
GRANT SELECT ("conversationId", "identityId", "policyGeneration", "deliveredRanges")
  ON TABLE public.conversation_receipt TO realtime_service;
-- Migration 012: content-free recovery retention on the existing pool.
GRANT SELECT ON TABLE public.messaging_sync_state, public.messaging_sync_change
  TO realtime_service;
GRANT UPDATE ("retainedThrough") ON TABLE public.messaging_sync_state
  TO realtime_service;
GRANT DELETE ON TABLE public.messaging_sync_change TO realtime_service;
GRANT EXECUTE ON FUNCTION public.messaging_cleanup_sync_changes(text, integer)
  TO realtime_service;
```

No message body, conversation subject, email, session token, full account access or business messaging writes are needed by realtime. Only the listed eligibility enums, protected membership/ownership columns, preference flags/version and current delivery coverage are selected; room occupancy additionally uses the explicitly consented bounded name projection and new room-preference SELECT grants above. Receipt routing does not need `readRanges`, `readReceiptGeneration` or `receiptRevision`. Realtime does not insert or update preferences, receipts or activity. Recovery cleanup can delete journal metadata and advance its retention floor; it cannot change the version counter or insert journal records. Authentication ticket deletion remains separate from messaging reads. Readiness probes all required columns without returning records or modifying data; apply these grants to an existing restricted realtime principal before deployment. Review inherited/public privileges as well as explicit grants, and never use the database owner as the restricted service. Real PostgreSQL tests verify narrow grants and deny sensitive reads/writes. See [PostgreSQL GRANT](https://www.postgresql.org/docs/17/sql-grant.html) for column privileges.

For migrations 013/014, a separately restricted **web writer** needs SELECT, INSERT and UPDATE on `public.account_presence_preference`; DELETE is unnecessary. Its existing user/session/profile and API-rate-limit grants remain required. Migration 014 additionally needs the following rights, alongside existing conversation writes and recovery grants. Substitute your existing web role:

```sql
GRANT SELECT, INSERT, UPDATE ON TABLE public.conversation_receipt TO web_service;
GRANT SELECT ("receiptPolicyGeneration", "receiptRevision"),
  UPDATE ("receiptPolicyGeneration", "receiptRevision")
  ON TABLE public.conversation TO web_service;
GRANT EXECUTE ON FUNCTION public.messaging_receipt_range_count(int8multirange)
  TO web_service;
GRANT EXECUTE ON FUNCTION public.messaging_append_sync_change_kind(text, text[], uuid, text)
  TO web_service;
GRANT EXECUTE ON FUNCTION public.messaging_append_receipt_sync_change(text, text[], uuid)
  TO web_service;
```

These explicit EXECUTE grants matter when PUBLIC/default function privileges have been revoked: the preserved three-argument recovery wrapper now invokes the new typed append helper. Functions use caller privileges and a fixed `pg_catalog` search path, without `SECURITY DEFINER`. Existing `messaging_append_sync_change(text,text[],uuid)` and `messaging_record_sync_change()` execution rights remain required. Recovery metadata still needs only state SELECT/INSERT/UPDATE and journal SELECT/INSERT/DELETE; journal UPDATE and state DELETE are unnecessary. A normal migration-owner web principal already has these rights. Keep web writers separate from realtime's read-only receipt columns; do not grant realtime receipt writes or the web proof secret.

The listener can reuse this restricted principal. A separate listener-only principal needs database `CONNECT` and permission for the ordinary `LISTEN`/liveness commands; it needs no table read/write privileges. PostgreSQL channels do not provide per-member authorization and notifications can be observed by other database users, so channel access is never trusted as an authorization boundary. Keep payloads minimal and validate every signal against application data. [PostgreSQL NOTIFY](https://www.postgresql.org/docs/17/sql-notify.html)

Web retains its existing authentication/business data permissions and ability to call `pg_notify`; trigger installation does not require granting realtime user/account writes. The migration principal must own or be allowed to alter the existing user/session tables and create the trigger functions in the application schema. It needs no new administrative extension for UUIDs on the supported PostgreSQL installation. Keep migration privileges separate from restricted service credentials where deployment setup permits. The Socket.IO connection budget is the configured authentication pool maximum **plus one** dedicated listener, independent of browser socket count. Enabled push adds a separate pool capped at two connections. Its [tested processor grants](browser-push-notifications.md#migration-roles-and-deployment) allow only required permission/message metadata and notification-table work. Prefer a dedicated `WEB_PUSH_DATABASE_URL` principal; omitting it reuses the database principal and therefore requires the union of both grant sets, even though pool capacity remains isolated. Private VAPID/storage keys stay in processor configuration rather than browser data or database grants.

## Health, readiness, logging and shutdown

Migration 012 records durable content-free messaging changes in each business transaction. PostgreSQL `NOTIFY` and Socket.IO remain the fast invalidation path; neither is the recovery acknowledgement. The authenticated web API replays recipient journal positions using per-session encrypted cursors and current read authorization. No broker, additional replica, socket, service or public event is added. See [messaging recovery](messaging.md#live-conversation-updates) and the [TS-RT-008 handover](ts-rt-008-handover.md).

The existing realtime process shares its authentication pool with a finite journal-retention job. Every 15 seconds it runs at most eight sequential batches of at most 1,000 deletions, yielding between batches and stopping early when a batch removes zero records. A short nonzero batch can mean the SQL 20-head fairness limit was reached; it does not prove no backlog remains. The SQL function locks up to 20 recipient heads in deterministic order with `SKIP LOCKED` before touching journal rows, deletes a contiguous prefix and advances the floor atomically. A seven-day age target and transactional 10,000-position per-member cap keep replay bounded; an older client must obtain authoritative bounded snapshots. Cleanup never deletes business messages, archives, read positions, participants or access generations.

The arithmetic ceiling is 32,000 expired metadata rows per minute before query/scheduling overhead, not measured deployment capacity. Busy locked heads can delay age cleanup; the per-member cap still applies on every append. `messaging_sync_cleanup_completed` reports deletion totals, batch count, elapsed milliseconds and budget exhaustion; `messaging_sync_cleanup_failed` reports aggregate progress without error text or private identifiers. Alert on repeated failures or sustained budget exhaustion and use the documented benchmark before changing a cleanup budget. Shutdown cancels the next timer and admits no further batch after the in-flight bounded query; the existing global shutdown deadline still applies.

Apply012 using the ordinary migration runner before updated binaries. Existing writer binaries are covered by the new SQL triggers without any socket payload change. A restricted web writer needs SELECT/INSERT/UPDATE on `messaging_sync_state`, SELECT/INSERT/DELETE on `messaging_sync_change`, and EXECUTE on `messaging_append_sync_change(text,text[],uuid)` and `messaging_record_sync_change()`; functions run with caller privileges. Journal UPDATE and direct state DELETE are unnecessary for normal web operations. Existing business-table permissions are still required. The normal owner-based web migration principal already has those rights. Give realtime only the narrow grants above. Keep012 and its grants on a binary rollback: old realtime omits age maintenance, while the append cap still bounds active users until a compatible cleanup process resumes. Do not rewrite previous migrations or delete journal tables as an incident response.

```sh
curl http://localhost:3001/health
curl http://localhost:3001/ready
```

`GET /health` remains a lightweight process check returning HTTP 200 and operational JSON (`status`, `service`, `uptime`, `timestamp`), independent of PostgreSQL. `GET /ready` returns 200 only after startup, outside shutdown, when required authentication/messaging/privacy/receipt columns, narrow permissions, enabled migration 005/009/010/011/012 access, ownership and recovery triggers, migration 013's privacy guards, migration 014's receipt preference/policy triggers, and the dedicated `LISTEN` subscription are available; otherwise it returns 503 with a generic body. Recovery readiness also checks journal SELECT, floor UPDATE, journal DELETE and cleanup EXECUTE privileges. Preference/receipt readiness uses only the columns listed above. Readiness probes remain coalesced and cached for two seconds, while current listener/shutdown state is checked outside that cache. Listener loss cannot leave stale cached HTTP 200 readiness. Unknown routes return 404. Shutdown marks both endpoints unavailable where a request can still be served.

`GET /push/ready` independently returns 200 for an operational enabled processor, or 503 with generic `disabled`/`unavailable` state. A healthy `/ready` does not prove push configuration or provider delivery, and push failure does not change ordinary Socket.IO readiness. The optional processor polls durable work every five seconds by default, performs bounded maintenance, and shares the existing start/stop lifecycle. Shutdown cancels its timer and physical requests and closes its separate pool; it does not add another executable, broker, listener or client socket.

`GET /email/ready` separately returns 200 for an operational enabled email processor, or 503 with generic `disabled`/`unavailable` state. Missing optional credentials, provider faults and email backlog do not redefine ordinary `/ready` or Socket.IO authentication. The existing process starts the bounded email sweep once and closes its own requests, timer and pool during the same bounded shutdown. Its account consent, source coverage, retry state and readiness remain independent of push. See the [email lifecycle and configuration](message-email-notifications.md).

Logs contain structured operational events, not cookies, raw tickets, complete hashes, credentials, headers, query strings, payloads or user records. Connection/authentication diagnostics use debug level; infrastructure failures are generic. No database exception text is returned to clients.

Look for `listener_starting`, `listener_subscribed`, `listener_connection_lost`, `listener_subscription_failed`, `listener_reconnection_scheduled` and `listener_stopped`. Repetitive listener/dispatcher warnings are rate-limited. Debug diagnostics report reconciliation start/completion; internal listener/dispatcher snapshots expose only lifecycle state, retry/queue counts and aggregate processing counters. They are not public debugging endpoints and expose no users, sessions, connection strings or database payloads.

SIGINT/SIGTERM stop new authentication and event admission, mark readiness unavailable, cancel listener retries, close the dedicated client, drain/cancel event work, stop monitoring/cleanup schedules, reject pending middleware, disconnect sockets, close HTTP/Socket.IO and close the shared pool. Shutdown is bounded and idempotent; normal exit succeeds and a deadline overrun force-closes resources and fails. Late listener callbacks cannot restart work or deliver events. Startup failures release allocated resources. Signal handlers belong only to the executable entry point, not server construction/tests.

TS-CHAT-012 also closes service-owned TCP preconnects and incomplete headers promptly during shutdown, including a partial second request on a reused keepalive connection. A weak per-socket count tracks unfinished admitted HTTP responses before handlers run and releases them once on finish/close. Active responses keep their existing graceful deadline; a stalled completed request still reaches that deadline and rejects. Late TCP accepts are rejected after logical shutdown starts, and upgraded transports retain their explicit cleanup. Permanent real-socket regressions cover these paths without extending the shutdown timeout.

## Railway deployment

Both services use repository root `/`, the existing npm lockfile and Node.js 24. Keep web build `npm run build`, start `npm start`, existing variables, and Pre-deploy Command `npm run db:migrate`. Deployment order is:

1. Apply all pending migrations through 016 and the narrow messaging/recovery-maintenance/privacy/receipt grants for realtime and any separately restricted web writer; when enabling push or email, also apply that channel's separate processor/web grants. Do not reset data or edit previous migrations.
2. Deploy the updated existing realtime service.
3. Verify `listener_subscribed` and HTTP 200 from `/ready`.
4. Deploy updated web code if required, retaining the existing auth/public realtime URL configuration.
5. Verify authentication, a test session revocation, account access invalidation, presence opt-in/opt-out and receipt delivery/read-consent boundaries using disposable test accounts.

For optional push, initially keep `WEB_PUSH_ENABLED=false`, migrate/grant first, configure matching web/processor keys, deploy both services and then explicitly enable it. Check `/push/ready` separately and use controlled fictional accounts to verify opt-in, current-device removal and account-wide withdrawal. Provider acceptance is not proof of OS display. Roll back by disabling push and stopping its processing; preserve migration 015 and saved privacy/receipt data. This guide describes deployment steps only; no live Railway setting or deployment is changed by the task.

For optional email, keep `EMAIL_NOTIFICATIONS_ENABLED=false` until migration 016, the channel grants, verified Resend sending domain, worker credentials and signed webhooks are ready. Use the existing `npm run realtime:build` / `npm run realtime:start` commands; no additional Railway service is required. Configure runtime variables on their documented web/worker owners and check `/email/ready` independently. Use capture providers for automated tests. Disable email before rolling back compatible binaries, preserving saved preferences, source coverage and acceptance history. Follow the [email deployment, DNS and webhook procedure](message-email-notifications.md); these instructions do not perform a deployment or send real mail.

Configure `tutorseekers-realtime` separately:

| Setting | Value |
| --- | --- |
| Build | `npm run realtime:build` |
| Start | `npm run realtime:start` |
| Pre-deploy | Empty; no migrations |
| Deployment health/readiness path | `/ready`, timeout 30 seconds |
| Initial replicas | 1 in one region |
| Restart | On Failure, maximum 10 retries |
| Draining | 10 seconds, longer than the normal five-second shutdown bound |

On web, retain Better Auth/OAuth variables and `DATABASE_URL`, and set `NEXT_PUBLIC_REALTIME_URL` to realtime's public HTTPS origin before building; optionally configure ticket TTL/rate. On realtime, configure its restricted private `DATABASE_URL`, `NODE_ENV=production`, exact web HTTPS origin(s) in `REALTIME_ALLOWED_ORIGINS`, and optional log/pool/auth/validation settings. If query connections use a transaction pooler, configure private `REALTIME_LISTENER_DATABASE_URL` with a direct or session-preserving URL to the same application database and cluster. Allow one additional connection in the database budget. Let Railway supply `PORT`. Do not copy Better Auth or Google secrets to realtime. No additional database, Redis, volume or storage service is introduced.

Generate a realtime public domain under **Settings → Networking → Public Networking**, or attach your custom domain; use its HTTPS URL and matching target `PORT`. HTTPS Socket.IO uses secure WebSocket upgrades and HTTPS polling on the same endpoint. The browser's origin is the web domain, not the realtime domain. A public client URL change requires a Next.js rebuild. Verify `/ready` for deployment and `/health` for process diagnostics. Railway's [health check](https://docs.railway.com/deployments/healthchecks) gates traffic switching and continues after activation for services without Serverless enabled. Verify effective restart behaviour and maintain independent monitoring.

Current [Railway Infrastructure as Code documentation](https://docs.railway.com/infrastructure-as-code) deprecates legacy `railway.json`/`railway.toml`: new services cannot opt in, and existing files stop being read on **1 January 2027**. Use dashboard settings for a new service. `railway.realtime.json` remains a schema-valid legacy/reference manifest, now recommending `/ready`; where legacy Config as Code is supported, select repository-absolute `/railway.realtime.json` on realtime only. Never apply it to the web service or rename it to auto-detected root `railway.json`. This ticket changes no live Railway resource and introduces no project-wide IaC framework.

Optional independent watch paths should include all relevant shared source and both package manifests:

| Service | Suggested root-relative patterns |
| --- | --- |
| Realtime | `/realtime/**`, `/shared/**`, `/package.json`, `/package-lock.json`, `/railway.realtime.json` |
| Web | `/src/**`, `/public/**`, `/db/**`, `/scripts/migrate.mjs`, `/shared/**`, `/package.json`, `/package-lock.json`, `/next.config.ts`, `/tsconfig.json`, `/postcss.config.*` |

## Automated testing

```sh
npm ci
npm run lint
npm test
npm run realtime:typecheck
npm run realtime:client:typecheck
npm run realtime:test
npm run realtime:build
npm run build
```

Run `npm run realtime:benchmark` separately for the opt-in synthetic performance comparison. It compiles the service and historical benchmark fixture, tests 1,000 through 20,000 simulated connections three times per implementation, and writes raw samples/median results under ignored `dist/realtime-benchmark/`. It covers registration, one removal, bulk removal, expiry renewal, simultaneous expiry, database-failure disconnection and timer/listener/index cleanup. The 20k historical scan implementation can take several minutes; do not run it against a live service. No network connections or database are used, and normal unit tests have no machine-specific elapsed-time assertions.

Ordinary tests use isolated dependencies and real Socket.IO clients with ephemeral ports. No test/development environment variable disables authentication. `npm test` includes existing authentication regressions and all root realtime tests. Production starts run compiled JavaScript without `tsx` or TypeScript installed at runtime.

The separate `npm run realtime:test:db` command requires `REALTIME_TEST_DATABASE_URL`, never falls back to normal `DATABASE_URL`, and fails rather than silently skipping when missing. Its safety checks require loopback, the exact database name `tutorseekers_realtime_test`, no URL query overrides and no production/Railway environment. It creates/removes only its own random schema and temporary permission-test role. The database must be disposable and its test principal must be able to create schemas, install PostGIS and create/drop that temporary role.

Create a separate disposable local container; do not reuse your developer or production database. For example, set shell `POSTGRES_PASSWORD` to a fresh temporary password, then:

```sh
docker run --rm --detach --name tutorseekers-realtime-test --env POSTGRES_DB=tutorseekers_realtime_test --env POSTGRES_USER=rt_test --env POSTGRES_PASSWORD --publish 127.0.0.1:55439:5432 postgis/postgis:17-3.7
```

Wait for `docker exec tutorseekers-realtime-test pg_isready -U rt_test -d tutorseekers_realtime_test`. Set `REALTIME_TEST_DATABASE_URL` to `postgresql://rt_test:<URL-encoded-temporary-password>@127.0.0.1:55439/tutorseekers_realtime_test` in that shell, then run:

```sh
npm run realtime:test:db
docker stop tutorseekers-realtime-test
```

Use `$env:REALTIME_TEST_DATABASE_URL='...'` in PowerShell or `export REALTIME_TEST_DATABASE_URL='...'` in a POSIX shell. Do not commit credentials or a real test URL. The container uses no existing named volume and `--rm` removes it after stopping.

The suite executes real migrations and SQL against PostgreSQL: concurrent single-use redemption, row-lock expiry, atomic rate limiting beyond redemption, session expiry caps, all roles/bans, cascade deletion, indexed bounded cleanup, session renewal/revocation, least-privilege readiness and denied sensitive access. It also exercises actual Better Auth cookies through ticket issuance and actual authenticated Socket.IO transports, upgrades, replay rejection, multiple tabs, trusted identity, session disconnection and database-outage health/readiness behavior.

The notification suite additionally verifies publisher commit/rollback and no delivery before commit, trigger/publisher envelope compatibility, native identical-payload coalescing, data/ticket preservation, harmless profile/session updates, A's two desktop tabs plus mobile/B/C recipient isolation, invalid/stale/duplicate signals, bans/role changes/deletion, expired/offline private recipients, and one dedicated listening client despite multiple sockets. It terminates only the captured isolated listener backend, verifies health/readiness separation and valid socket continuity, revokes a session while disconnected, then confirms re-subscription, reconciliation, exactly one subsequent test delivery and no listener backend after shutdown. The test principal must be able to terminate its own captured test backend; no production process is targeted.

### Installed-browser suite

`npm run realtime:test:browser` uses Node's test runner and `playwright-core` with an already installed Chromium browser. It does not download a browser or install a second test framework. On Windows it defaults to `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`; set `REALTIME_BROWSER_EXECUTABLE` to the installed Chromium/Edge executable on another machine.

Use the separate disposable PostGIS database above and reserve two unused local ports. Stop local web/realtime watchers first. Build web with `NEXT_PUBLIC_REALTIME_URL=http://127.0.0.1:3001`, then run the guarded suite with these explicit shell variables:

```powershell
$env:NEXT_PUBLIC_REALTIME_URL = 'http://127.0.0.1:3001'
npm run build
$env:REALTIME_BROWSER_WEB_URL = 'http://localhost:3000'
$env:REALTIME_BROWSER_REALTIME_URL = 'http://127.0.0.1:3001'
# Set REALTIME_TEST_DATABASE_URL privately to the separate disposable database.
npm run realtime:test:browser
```

Use equivalent `export NAME=value` assignments in a POSIX shell. The browser suite refuses missing test variables, non-loopback URLs, the wrong database name, URL query overrides and production/Railway execution. It applies migrations only in a new random schema, starts the production Next.js build and realtime with that schema's database connection, and removes only that schema afterward. Existing `.env` values and the normal database are not modified. The suite generates temporary account credentials in memory and signs up/signs in through the real email UI. It records only counters and boolean assertions, with no screenshots, traces, cookie captures, ticket contents or private payload dumps.

The real browser checks anonymous rendering, one authenticated connection, polling/WebSocket upgrade, persistent client navigation, multiple tabs and independent sessions, fresh-ticket reconnection, realtime downtime without blocking web navigation, failed sign-out recovery, both successful sign-out controls, cross-tab account changes and polling fallback when upgrades are unavailable. It also applies a committed role change to a separate disposable member and verifies a fresh-ticket replacement socket with the current role, then externally deletes that member's session and verifies immediate server cleanup and anonymous browser authentication. Server room/socket inspection stays inside the Node harness through the existing server-construction API; no client diagnostic endpoint or public `window` socket is added.

TS-RT-007D makes transport-dependent scenarios wait for actual server-side WebSocket upgrades and the expected account/session ownership. Offline tests wait for both original tab sockets to disappear while the independent device stays connected; recovery establishes both fresh sockets before exact ticket assertions. Service downtime and fixture teardown preserve the original failure while attempting independent cleanup and a safe fresh-service restart. Run the complete lifecycle suite three consecutive times against the same production build, sequentially with the other browser suites; a failed execution resets its success streak. Use `REALTIME_BROWSER_EXECUTABLE` to verify each available Chromium/Edge executable. The [stabilisation handover](ts-rt-007d-handover.md) records actual versions, repeated results, diagnostics and limits. Production transport and shutdown configuration are unchanged.

## Testing with two accounts and troubleshooting

Use two separate browser profiles or private windows and sign into two test accounts through the unchanged UI. Each authenticated tab connects automatically through its provider. No console ticket request or manually exposed socket is needed. Never paste cookies, account passwords, tickets or private network captures into repository files, shell history, logs, issue comments or URLs. The disposable browser/integration suites demonstrate independent identities/sessions without committing credentials or revealing their tokens.

In DevTools Network, filter by `realtime/ticket` and `socket.io`. Verify a no-body same-origin ticket POST with `Cache-Control: no-store`, initial polling followed by a WebSocket upgrade, and no ticket in the transport URL. Do not share the ticket response or WebSocket handshake content. Navigate between the existing footer links to verify the same connection stays open without another ticket. Temporarily stop/restart realtime or use DevTools offline mode, then verify recovery issues a new ticket. Sign out through the navbar and account controls to verify immediate local/cross-tab transport cleanup; an independent profile remains connected. An account-level ban or role change affects stale connections on subsequent server validation.

| Symptom | Check |
| --- | --- |
| Ticket endpoint 401 | Sign in on the web origin; the session may be revoked/expired. |
| Ticket endpoint 403 | Exact `BETTER_AUTH_URL` Origin, same-origin request, active ban or unsupported role. |
| Ticket endpoint 429 | Respect `Retry-After`; tabs share one session allowance. |
| `AUTH_INVALID` | Obtain a fresh ticket; it may have expired or a previous attempt consumed it. |
| `AUTH_UNAVAILABLE` / readiness 503 | Database reachability, migrations through 014, enabled access/generation/ownership/recovery/privacy/receipt triggers, required narrow grants and bounded pool capacity. |
| Health 200 but readiness 503 | Check authentication readiness and `listener_subscribed`; the process can remain healthy during a listener/database interruption. |
| Listener repeatedly reconnects | Verify its private URL reaches the same database through a direct/session-preserving connection, database connection budget, firewall and TLS requirements. |
| Committed invalidation appears delayed | Verify migration 005 triggers are enabled, listener is subscribed, dispatcher is not saturated and the relevant authoritative validation can complete; periodic checks remain the fallback. |
| Trusted Origin still cannot connect | Origin is only a browser boundary; a fresh valid ticket is also required. |
| Polling works but upgrade fails | Check HTTPS URL, `/socket.io/`, proxy upgrade support and upgrade Origin. |
| Local port collision | Unset inherited `PORT`; use web 3000 and realtime 3001. |
| Environment edits have no effect | Restart realtime and check shell/Railway overrides; it loads `.env`, not `.env.local`. |
| Browser URL edits have no effect | Restart development web or rebuild production web; `NEXT_PUBLIC_REALTIME_URL` is embedded in the browser bundle. |
| Web works but no browser realtime connection | Check confirmed Better Auth session, public browser URL, HTTPS in production and exact realtime allowed web origin. |

## Ephemeral typing indicators

TS-RT-009 uses the existing authenticated provider and protected user routing. A narrow typed publisher sends best-effort start/stop signals only while its current owned socket is connected; it never buffers offline activity. The selected composer reports genuine value-changing input, including mobile input, paste, replacement, deletion and IME. Focus, restored drafts, rendering and reconnect do not start activity. Initial input sends immediately, further input refreshes at most every three seconds, and four seconds of inactivity stops. Submission, clearing, selection changes, hidden tabs, permissions and disposal stop immediately where transport is available. Failed submission leaves typing stopped until another edit.

The service uses one bounded in-memory typing manager, not another connection registry or service. Each socket contributes to at most one conversation; participant aggregation preserves another tab's active contribution. The authenticated sender/session and currently communicating recipients are resolved from existing permission metadata. The canonical send policy excludes direct blocks and closed/restricted conversations even where historical messages remain readable, and retains the complete supervised tutor/student/verified guardian arrangement. No client can supply a sender, recipient, room or permission claim. Recipient names come from existing authorised browser participant data; the wire carries only the already-exposed user identifier.

Exact shape/version/identifier guards and in-memory admission precede SQL. Continuous same-conversation refreshes require two seconds spacing. Socket starts allow a 12-event burst replenished at 1.2/second; account starts allow a 30-event burst replenished at 3/second. Stops bypass start limits. At most 20,000 registered typing sources, 256 queued permission operations and eight in-flight lookups are retained. Equivalent simultaneous checks for the same user/session/conversation coalesce; different sessions require their own current session validation. No indefinitely cached allow decision exists. Overload suppresses optional activity without blocking HTTP messaging, recovery or transport authentication.

One indexed expiry queue and shared timer cover source/lookup deadlines. Server activity expires after eight seconds; the receiving client independently expires after ten seconds. Relevant committed access/capability notifications synchronously fence older lookups before dispatcher admission and clear affected activity. Listener reconciliation clears old activity; unhealthy notification subscription suppresses new starts. A missed access signal cannot refresh from a cached decision: the next admitted refresh must pass a fresh authoritative query. Until then, expiry bounds an abandoned indicator. A stop tombstone targets only the previous authorised audience to clear an already displayed indicator; it discloses no new activity.

Typing creates no PostgreSQL write, NOTIFY, message, timestamp, read/unread change, archive update, access generation or recovery position. It uses existing narrow metadata grants and never reads private message bodies. No migration, production variable, additional socket, replica or Railway service is required. Shutdown releases the manager with the existing service lifecycle. See the [handover](ts-rt-009-handover.md) for executed acceptance evidence and [benchmark](messaging-typing-benchmark.md) for query cost, cleanup and explicit capacity limits.

## Optional online presence

TS-RT-010 publishes only **Online**, **Away** or **Offline** for an eligible adult who explicitly enables **Show when I’m online** under account Privacy. Every existing and future account starts with sharing disabled. Eligibility uses the existing trusted server-side adult age category and account/messaging policy; this ticket adds no age-verification or public profile-editing flow. Under-18 members never publish presence, but can view an opted-in eligible adult in a currently authorised supervised conversation. A hidden, ineligible, unknown, expired or ungranted participant has no indicator; it is never relabelled Offline.

Both viewer and target must satisfy the current canonical communicating relationship, including direct blocks, closure/restriction, participant membership and the complete supervised tutor/student/verified guardian arrangement. Historically readable messages alone do not grant presence. The client renders only known non-self participants granted for that particular conversation. Selected participant labels include status text; direct inbox avatars have an accessible status label. No last-seen timestamp, explanation for hidden status or public account-wide presence endpoint is exposed.

The existing provider owns the only authenticated socket. These exact version-1 contracts extend its narrow typed publisher and receivers:

| Event | Direction | Payload beyond `version:1` |
| --- | --- | --- |
| `presence:subscribe` | Client to server | `subscriptionId` UUID and up to 50 distinct `conversationIds`; full replacement, with an empty list to unsubscribe |
| `presence:activity` | Client to server | None |
| `presence:visibility` | Client to server | `visible` boolean |
| `presence:snapshot` | Server to client | Current `subscriptionId`, positive int64 decimal `sequence`, conversation-specific participant grants and at most 100 participant/status entries |
| `presence:changed` | Server to client | Current `subscriptionId`, `sequence`, `participantId` and `status` |
| `presence:removed` | Server to client | Current `subscriptionId`, `sequence` and participant identifiers to remove from grants and status state |
| `presence:preference` | Server to its owner's devices | `eligible`, effective `shareOnlinePresence` and nonnegative int64 decimal `preferenceVersion` |

Every payload has exact shape, version, identifier, deduplication and size guards. The browser never supplies a target user, room, permission, activity content or timestamp. Subscribe and visibility use normal emits only on the current connected scope, so transport backpressure does not silently discard a one-shot visibility transition. Ordinary activity remains volatile; none of these signals is buffered while disconnected. The selected conversation has priority, followed by inbox rows intersecting the list viewport plus an 80px overscan. Coalesced replacement subscriptions retain at most 50 conversations, independent of the bounded inbox's other rows. The client does not periodically resubscribe while healthy. An unanswered initial subscription has a 12-second deadline and at most three finite backoff retries; reconnect establishes a fresh subscription identifier. Old account, socket, subscription and sequence scopes cannot restore retired indicators, and a removal requires a fresh snapshot grant before later changes can display that participant again.

Confirmed opted-in clients report genuine input at most once per 60 seconds, without reading or transmitting key values, message content, pointer coordinates or URLs. Visibility is a separate minimal report and does not spend that ordinary-input budget. The initial visible state and genuine foreground/focus establish current activity; rendering, restored drafts and background timers do not create ordinary input. There is no periodic activity heartbeat. Accounts aggregate independent tabs/devices: recent activity is Online, five minutes without activity or 30 seconds continuously hidden becomes Away, and loss of the final connection has a 15-second grace before Offline. Another active device keeps the account Online. Explicit opt-out, confirmed logout or revoked access does not receive a disconnect grace period.

One batched current metadata query resolves the owner, sessions, preferences and requested canonical relationships. Server-owned renewal runs every 60–75 seconds with a 90-second permission lease. Ordinary activity/visibility changes use already authorised bounded state and issue no SQL. Public received state and the private own-preference authority independently expire on the client after 120 seconds without confirmation; an expired own authority stops activity reporting without claiming the saved preference changed. Listener loss, stale permission results and overload fail closed for optional presence while ordinary HTTP messages, typing, unread totals and durable recovery remain independent.

The manager caps registered sources at 20,000, retained accounts at 40,000, conversation subscription edges and authorised target edges at 100,000 each, and internal relationship dependency edges at 200,000. Permission work has eight physical slots, 256 waiting operations and a 2.2-second logical deadline; a timed-out adapter retains its physical slot until settlement. One indexed expiry heap and shared timer process at most 500 due entries per callback. Accounts without sources or watchers expire after 90 seconds. Participants and recipient sockets are deduplicated, so multiple contributing devices do not duplicate a participant indicator. Unchanged aggregate status/preference versions are memoized to avoid repeated audience traversal; changed public status still goes only to current authorised subscribers, while private policy hints go only to that owner's devices. These are resource bounds, not measured production-user capacity.

Migration `013_account_presence_privacy.sql` introduced only `userId`, explicit `shareOnlinePresence` and its concurrency `version`. An absent row means false/version 0; no bulk opt-in or activity backfill occurs. The guard prevents resetting a live account's marker by deletion or ownership changes, and meaningful preference changes increment the version and emit one minimal transactional invalidation. Activity, visibility, subscriptions and status transitions create no PostgreSQL write, NOTIFY, recovery position, unread change or activity history. The presence lookup itself uses its original three preference columns; current deployments also require migration 014 and the [current privacy/receipt grants](#database-permissions) before realtime readiness, followed by web. Keep the additive preference table and existing saved choices during binary rollback; do not rewrite applied migrations or reset data.

The authenticated [account privacy HTTP API](messaging.md#optional-online-presence) provides explicit GET/PATCH settings with version-conflict handling. Ordinary global presence initialization uses the own private preference event on the existing socket and needs no initial HTTP request. Opening account Privacy fetches authoritative settings; stale updates refresh before any explicit retry. No production environment variable, dependency, second socket, service or browser storage is added. Run `npm run messaging:test:presence` against the guarded fixture and matching production build, and `npm run messaging:benchmark:presence` for isolated cost measurements. The [TS-RT-010 handover](ts-rt-010-handover.md) records executed validation status; the [presence benchmark](messaging-presence-benchmark.md) distinguishes measured workloads from capacity limits.

## Message receipt invalidation

TS-RT-011 reuses the existing socket, protected user rooms, PostgreSQL listener and bounded dispatcher. Committed full-body delivery acknowledgements and shareable reads publish `message.receipts_changed {conversationId,userId}` inside the same transaction as exact coverage. The `userId` is the receiving owner; the realtime store revalidates the current adult direct send arrangement and persisted current-policy delivery evidence before targeting the counterpart's devices. Read-consent changes publish `receipts.preference_changed {userId}`. Internal envelopes include the existing version/event metadata, never message bodies, subjects, private cursors, read times or coverage ranges.

The browser receives only `conversation:receipts-changed {version:1,conversationId,reset}`. Ordinary targeted changes use a UUID; a generic withdrawal may use `conversationId:null` only with `reset:true`. The separate private `receipts:preference` hint contains `version:1`, effective `eligible`/`sendReadReceipts` and `preferenceVersion`; it is emitted on relevant preference changes, not every connection or renewal. The existing `presence:preference` payload stays exactly unchanged. Receipt invalidations trigger bounded metadata projections, not message-body downloads, normal inbox reconciliation, unread-count refreshes or draft checks.

Migration 014 stores one bounded `conversation_receipt` row per receiving membership, with delivered/read multiranges and current policy/disclosure generations. Public projections intersect coverage with the requesting viewer's actual outgoing messages. Genuine mixed-body delivery and fully verified receiver-own read gaps can provide neutral internal compression; own-only claims cannot mutate receipts, and missing/unwitnessed peer positions cannot be bridged. Read-gap checks are limited to 512 candidates of at most 100 positions each. Current communication permission requires an eligible adult direct pair; supervised or historically readable-only conversations cannot disclose public receipts. Relevant account/profile/membership/block/status DML retires old proof/coverage through a targeted policy generation. Read/archive updates do not advance that generation. Receipt changes reuse the existing per-recipient durable journal with kind `receipts`; `X-Messaging-Sync-Version:2` exposes `receipts.changed`, while default version 1 receives the compatible coarse conversation invalidation. No new replay table, broker or service is added.

The web signs full-body coverage with a domain-separated key derived from the existing stable `BETTER_AUTH_SECRET`. Proofs bind user/session through an HMAC, conversation, exact body sequences, read-access generation, receipt policy and read-consent generation. They remain valid for long study sessions under that same current authority; there is no arbitrary proof TTL or attention/reading-time claim. Every acknowledgement rechecks the current session and policy. A sequence-only legacy read is private. A fresh enabled proof can disclose only actual private-cursor advancement intersected with its proved coverage; disabled or old-generation witnesses never disclose earlier reads. See the [HTTP and privacy contract](messaging.md#message-delivery-and-optional-read-receipts).

Deploy 014 and grants, then realtime and readiness, then web. No new environment variable, dependency, replica, socket, browser storage or Railway setting is required. Keep one realtime replica and the existing transport constraints. During rolling client upgrades, default privacy GET/PATCH and presence packets retain their exact old shapes; legacy clients do not acknowledge delivery or make public reads. A receipt without confirmed current evidence stays Sent/unknown rather than being inferred from presence. On binary rollback, keep 014, its table/columns, consent generations, recovery entries and grants; do not drop data, reset private cursors or rewrite older migrations. Updated clients require a compatible web API for optional receipt features. TS-RT-012 is not implemented by this ticket. See the [receipt handover](ts-rt-011-handover.md) and [benchmark](messaging-receipts-benchmark.md).

## Optional browser notifications

TS-RT-012 uses the existing realtime process as a bounded durable-job processor, without adding a browser Socket.IO connection or changing unread/read semantics. Message transactions enqueue only eligible subscribed unread recipients. Dispatch revalidates the current session, subscription generation, explicit account consent and complete canonical SEND arrangement; a direct block suppresses push even when historical messages remain readable. Payloads contain opaque notification/generation UUIDs and a plural flag, never a sender, body, subject, conversation ID or unread count. Native permission and device ownership remain separate from the account preference.

The [browser notification guide](browser-push-notifications.md) covers exact APIs, platform limits, encrypted credentials, endpoint/DNS restrictions, retries, retention, key rotation, grants and non-destructive rollback. Missing optional configuration disables only push. Its separate pool, bounded physical concurrency and retry deadlines keep provider latency outside the authentication/messaging query pool. One realtime replica remains the supported initial deployment; durable claim leases do not resolve Socket.IO polling affinity or distributed-room routing.

## Optional unread-message email

TS-RT-013 uses durable, recipient-level PostgreSQL batches and a separate two-connection email pool in the existing realtime process. Account consent defaults off and requires current trusted adult eligibility plus a verified address. The default delay is 15 minutes, with a 60-minute minimum interval and three recipient notifications in a rolling 24 hours. Current private unread state, canonical SEND permission, membership, blocks, consent generation and address suppression are rechecked before delivery. Signed-out recipients and users without browser push can receive eligible mail; presence or successful push never replaces the unread check.

Message transactions create only new eligible source intents; no provider call runs inside a transaction and historical unread messages are not backfilled. Fixed batch membership, leases, stable Resend idempotency keys, finite retries and conservative unknown-acceptance reservations coordinate concurrent email workers without changing ordinary message/read/recovery owners. Email worker scaling does not remove the existing Socket.IO room/affinity constraints. The [email operational guide](message-email-notifications.md) documents authoritative address access, exact separate grants, generic templates, signed bounce/complaint correlation, local capture and retention; the [TS-RT-013 handover](ts-rt-013-handover.md) records executed validation and remaining external configuration. No real delivery or production deployment is claimed here.

## Next tickets and scaling

### Group message moderation (TS-CHAT-014)

Migration 031 adds independent transactional `chat.room.message_moderated` and `chat.moderation.case_changed` signals to the existing listener. A newly accepted report separately publishes account-only `chat.moderation.investigator_withdrawn` in the same transaction to clear that reporter's conflicted investigation state across devices. These signals use strict field allowlists; they carry no original body, explanation, reporter evidence, notes or free-text reason. Realtime selects only current routing/visibility metadata. Readiness requires the six moderation guards/change triggers and their exact metadata column grants. Do not grant realtime report `information`, action `protectedText`, case `category` or original message bodies.

The bounded moderation publisher batches at most 32 message targets and slices at most 1,000 connected users per query, with finite running passes, coalesced follow-ups and yielded emission chunks. It completes all content slices before looking up investigation metadata. Indexed/materialised case candidates, previous-inspection lookup and a bounded author-promotion witness avoid the measured repeated history work. Content changes have their own per-message monotone revisions and exact current admission/session routing; they do not restart typing or occupancy. Multi-device leases use the latest valid session expiry within the 30-second authority cap, while each socket independently rejects its own expiry/revocation. Confirmed authority changes fence pending/held work. Listener loss and reconnect recover through current HTTP reconciliation. Overflow content recovery uses finite yielded subscribed-source passes, preserving safe typing/admission work and awaiting completion on shutdown. Moderation message IDs share the existing batched unread audience lookup.

Client `chat:room-message-moderated` is limited to room/subscription/message identifiers, revision and removed flag plus version. Queue `chat:moderation-changed {version:1,reset}` is private and contains no case/count/category; security withdrawal conceals held metadata/evidence, ordinary changes preserve running progress. Brand-new protected cases emit no lower-investigator hint. A confirmed ordinary-to-protected transition sends a generic withdrawal to investigators currently eligible under the former ordinary-case policy, without exposing protected details or keeping a historical-view ledger. Evidence remains a separate explicit audited HTTP operation, never a socket payload.

The existing notification publisher fences a removed target before asynchronous publication completes. Targeted `chat:notification-withdrawn {version:1,roomId,messageId}` reaches only sessions recorded as receiving that contribution; client aggregation subtracts it and preserves unrelated alerts, fixed deadlines and sound pacing. Restored/ever-moderated originals cannot be replayed as new-message alerts. No new socket, broker, polling, group email or push is added. See [moderation architecture and deployment](chat-room-moderation.md) and [the validation handover](ts-chat-014-handover.md). Moderation writes default off until all serving readers enforce removed-content visibility; rollback must retain compatible readers and additive evidence/state.

TS-RT-003 supplies protected rooms, TS-RT-004 the persistent provider/hooks, TS-RT-005 transactional notifications, TS-RT-006 live aggregate unread counts and TS-RT-007 live incoming conversation updates. TS-RT-008 adds durable missed-change detection and bounded current-state recovery; TS-RT-009 adds ephemeral authorised typing, TS-RT-010 opt-in adult presence and TS-RT-011 exact delivery/optional read receipts. PostgreSQL remains authoritative and `LISTEN/NOTIFY` remains a transient change signal; neither typing nor presence activity enters durable recovery.

Keep one realtime replica initially. Multiple instances need a compatible Socket.IO adapter and careful transport routing; an adapter alone does not provide HTTP polling session affinity. Railway's current [scaling documentation](https://docs.railway.com/deployments/scaling) says sticky sessions are unsupported. Resolve that constraint before adding replicas with polling. Future work may add admission/rate controls, while privileged business operations must always authorize their own current data.
