# Realtime service

TS-RT-001 introduced the independent Socket.IO process. TS-RT-002 authenticates every application-level connection with a short-lived, single-use ticket backed by Better Auth's PostgreSQL sessions. TS-RT-003 adds server-managed user/session rooms, private-delivery primitives, targeted disconnection and an indexed session-expiry scheduler. TS-RT-004 adds the persistent browser provider, typed hooks, fresh-ticket reconnection and immediate sign-out cleanup. Only authenticated connections can use `system:ping`; business events remain future work.

## Architecture

| Process | Local endpoint | Responsibility |
| --- | --- | --- |
| `tutorseekers-web` | `http://localhost:3000` | Next.js, Better Auth, ticket issuance, browser provider/hooks, existing database access and UI |
| `tutorseekers-realtime` | `http://localhost:3001` | Node HTTP server, Socket.IO authentication, user/session rooms, private delivery, session validation, cleanup, health and readiness |

Both processes use one root npm package and the same PostgreSQL database, but start and build independently. Realtime uses `node:http` and `pg`; it does not import Next.js or Better Auth and does not require `BETTER_AUTH_SECRET`, OAuth credentials or browser cookies. The web process works without realtime. Different Railway domains are supported because the browser sends a ticket rather than sharing authentication cookies with realtime.

The existing `/messages` and `/lessons` pages remain protected placeholders, and the unread badge remains zero. Existing sign-in, account roles, UI and database migration ownership are unchanged. No messaging, notifications, presence, PostgreSQL `LISTEN/NOTIFY`, conversation/lesson rooms or SSE migration is implemented. TS-RT-004 promotes the existing `socket.io-client` version to a runtime dependency and adds development-only DOM/browser test tools. It adds no migration or live Railway resource change.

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
realtime/src/database.ts             # one bounded pg pool per process
realtime/src/auth/                   # redemption, middleware, monitoring, cleanup
realtime/src/auth/expiry-queue.ts     # indexed minimum heap for trusted expiry
realtime/src/connections/            # server-only room naming and management
realtime/src/readiness.ts            # coalesced/cached readiness probes
realtime/src/server.ts               # construction, listening and lifecycle
db/migrations/004_realtime_auth_tickets.sql
tests/realtime-*.test.ts             # isolated Node/Socket.IO tests
tests/integration/realtime-auth.test.ts # real disposable PostgreSQL suite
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

Setup creates `.env` only when missing, preserves existing values, starts local PostgreSQL and applies pending migrations without resetting data. An existing installation needs migration 004: `npm run db:up` followed by `npm run db:migrate`. Never replace a working `.env` with the example or reset an existing database to install this ticket.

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
| `NEXT_PUBLIC_REALTIME_URL` | Local `http://localhost:3001`; required public HTTPS origin in production | Web browser build; public, contains no secrets |
| `REALTIME_TEST_DATABASE_URL` | Explicit local disposable test database only | Integration test command only |

Allowed origins are exact HTTP(S) origins: scheme, hostname and optional port. Credentials, paths, queries, fragments, wildcards and `null` are rejected; an optional trailing slash is normalized. Missing or malformed production configuration fails safely without echoing its value. Pool acquisition and database statements are capped at two seconds each (or the smaller configured auth timeout); the driver query deadline adds a 100 ms safety margin and idle connections expire after 30 seconds.

Keep secrets out of `NEXT_PUBLIC_*`: Next.js exposes those variables in browser builds. Realtime receives no Better Auth secret or session token. Do not set `NODE_ENV=development` in shared `.env`, because the installed Next.js production build rejects that setting; development is already the realtime default.

The browser reads the literal `process.env.NEXT_PUBLIC_REALTIME_URL` reference so Next.js can replace it at build time. Changing the deployed URL requires a new web build. It must point to the public realtime origin, never a Railway private hostname, database URL or credential-bearing URL. Missing/invalid production configuration disables realtime with a sanitized diagnostic while the website continues to work; it does not fall back to localhost or fail the build. Plain HTTP is allowed for explicit loopback development/test origins. The exact web-origin allowlist is configured independently on realtime.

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

`shared/realtime` defines `ClientToServerEvents`, `ServerToClientEvents`, `InterServerEvents`, `SocketData`, acknowledgement types and authentication error codes. The only application event remains:

```text
authenticated client -> system:ping(acknowledge)
server -> acknowledge({success: true, timestamp: Date.now()})
```

The acknowledgement contains no private information. No client-controlled room subscriptions, broadcasts or business handlers exist. Future names such as `message:created`, `message:read`, `message:unread-count`, `notification:created`, `presence:changed`, `typing:started`, `typing:stopped`, `lesson:updated` remain documentation only.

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

The production `ServerToClientEvents` map remains empty. Future tickets can extend it with approved contracts; tests use their own event map rather than adding artificial production business events. A conceptual server-side example with a **test-only** contract is:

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

These methods disconnect transports; they do not mutate Better Auth sessions or database users. Durable sign-out, bans or account revocation must first happen in Better Auth/PostgreSQL, followed by the corresponding disconnect operation when immediate local cleanup is needed. Otherwise a still-valid session may obtain a fresh ticket and reconnect.

Targeted disconnection cancels matching pending room initialization as well as ready connections. If it overlaps an earlier ticket-redemption query, authentication revalidates the resulting session before acceptance within the existing timeout. This uses one process-local operation counter, not retained user/session tombstones. Periodic validation still governs revocation changes made elsewhere unless an immediate local disconnect is requested.

Clients have no join/leave/subscribe/broadcast/disconnect-user handlers, generic emit endpoint, room inspector, or member/count enumeration endpoint. Spoofed user IDs, session IDs, roles and room names cannot influence membership. Multiple tabs and devices remain supported without evicting earlier connections. Local counts describe this single realtime process; a live transport does not prove that a person is viewing the website, is online in a product sense, or is available for a lesson. Presence remains a separate feature.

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

`ServerToClientEvents` is deliberately still empty, so there is no production business event to subscribe to yet. Future approved contracts can add an event and consume it with `useRealtimeEvent`. Component tests use a separate typed test-event map to prove stable callbacks and cleanup; that test contract is not added to production shared events. No notification/message/unread badge state is changed here.

Each connection attempt posts to the same-origin `/api/realtime/ticket` with `credentials: "same-origin"`, `cache: "no-store"`, an abort signal and no request body. The ticket remains only in transient memory and is passed in `auth: {ticket}` to a new connection; automatic Socket.IO reconnection is disabled. The client rechecks the authoritative Better Auth session before accepting an attempt, closes stale generations and clears handshake auth after use. Plaintext tickets never enter React state/context, URL parameters, logs, local/session storage, IndexedDB or persistence caches.

Retries use capped exponential backoff: nominal delays of 1, 2, 4, 8, 16 and 30 seconds, with equal jitter between half and all of that delay. Ten seconds of stable connection resets backoff. HTTP 429 honors `Retry-After` seconds or HTTP date; a missing/invalid value uses a conservative one-minute delay. HTTP 401 triggers a fresh Better Auth session check; a confirmed invalid session stops connection attempts. HTTP 403 stops the denied attempt, and temporary ticket/authentication/service failures back off without blocking the site. Socket authentication failures discard the attempted ticket. Generic server disconnects revalidate authentication before reconnecting, since the server may have revoked the session.

Offline transitions cancel pending connection work. Online, visibility and page lifecycle events resume eligible recovery without polling for connectivity continuously or reconnecting a healthy socket merely because the window gained focus. Closing/replacing a page tears down its owned connection. A tab's connection does not represent product presence or prove that the member is actively viewing it.

Both existing sign-out controls suspend their realtime connection before calling Better Auth, abort in-flight work and notify sibling tabs with a nonsensitive invalidation signal. No credentials or tickets are shared between tabs. Successful sign-out leaves the old connection closed; failed sign-out retains the existing error message and only reconnects after authoritative revalidation confirms a still-valid session. Sign-in and Google connection flows retain their existing behavior. Better Auth's session synchronization and fresh session checks also cover changes made in another tab; separate browser profiles/devices keep their independent sessions.

Realtime delivery is ephemeral. A reconnect obtains a fresh ticket but does not replay missed events or fetch business state; recovery of missed message/notification data belongs to TS-RT-008. PostgreSQL remains the source of truth.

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

Revocation is periodic, not instant. The default validation interval is 60 seconds **after the previous sweep finishes**. The expected maximum delay includes that interval and current/new sweep work. For `B = ceil(active unique sessions / 100)`, budget conservatively for the interval plus up to two sweeps of bounded database work. Acquisition and query budgets total about 4.1 seconds per batch by default; a new connection may add a bounded initialization query of up to 2.1 seconds. A conservative database-work budget is therefore the interval plus `2 * B * 6.2` seconds, apart from event-loop scheduling. A small healthy deployment normally observes revocation within roughly 60 seconds plus query latency. The last verified session expiry is always an earlier hard deadline and is never extended by a pending or failed check. Database-relative lifetimes are conservatively anchored to the beginning of the server query, so initial clock skew/query latency cannot extend trust.

On the first validation query failure, **all** tracked sockets are disconnected immediately; there is no outage grace period that indefinitely trusts cached sessions. An outage is detected by the next scheduled validation, not instantly when the database fails. New authentication fails closed with `AUTH_UNAVAILABLE`. A recovered client must obtain a new ticket. Future privileged operations still need their own authorization checks; future event-driven revocation can shorten this delay.

One cleanup scheduler runs after each previous cleanup completes, normally every 60 seconds. It deletes at most 500 expired ticket rows and 500 expired rate-window rows per run using expiry indexes and rechecks, without scanning the full table on every authentication. Cleanup does not overlap or create a timer per ticket; failures are logged generically and retried on the next run. Session deletion cascades outstanding tickets and rate state immediately.

## Database permissions

Use the existing web/database migration principal for web authentication and ticket issuance. Realtime does not run migrations and can use a separate login restricted to the following grants, adjusted for your database/schema and an existing `realtime_service` role. Provision its password privately, outside this repository.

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
```

No `account` access, session token/email reads, role/password/account writes, ticket insertion, table creation or migration permissions are needed by realtime. Review inherited/public privileges as well as explicit grants: do not use the database owner or an administrative account for the restricted service. Readiness verifies required table access and deletion permissions without modifying data. The real PostgreSQL test suite verifies these column grants and confirms that sensitive reads and role writes are denied. See [PostgreSQL GRANT](https://www.postgresql.org/docs/17/sql-grant.html) for column privileges.

## Health, readiness, logging and shutdown

```sh
curl http://localhost:3001/health
curl http://localhost:3001/ready
```

`GET /health` remains a lightweight process check returning HTTP 200 and operational JSON (`status`, `service`, `uptime`, `timestamp`), independent of PostgreSQL. `GET /ready` returns 200 only after startup, outside shutdown, when the authentication database, tables and required access are available; otherwise it returns 503 with a generic body. Readiness probes are coalesced and cached for two seconds to limit repeated database traffic. Unknown routes return 404. Shutdown marks both endpoints unavailable where a request can still be served.

Logs contain structured operational events, not cookies, raw tickets, complete hashes, credentials, headers, query strings, payloads or user records. Connection/authentication diagnostics use debug level; infrastructure failures are generic. No database exception text is returned to clients.

SIGINT/SIGTERM stop new authentication, mark readiness unavailable, stop monitoring/cleanup schedules, reject pending middleware, disconnect sockets, close HTTP/Socket.IO and close the shared pool. Shutdown is bounded and idempotent; normal exit succeeds and a deadline overrun force-closes resources and fails. Startup failures release allocated resources. Signal handlers belong only to the executable entry point, not server construction/tests.

## Railway deployment

Both services use repository root `/`, the existing npm lockfile and Node.js 24. Keep web build `npm run build`, start `npm start`, existing variables, and Pre-deploy Command `npm run db:migrate`. Deploy the additive migration before the new realtime code starts accepting authenticated clients.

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

On web, retain Better Auth/OAuth variables and `DATABASE_URL`, and set `NEXT_PUBLIC_REALTIME_URL` to realtime's public HTTPS origin before building; optionally configure ticket TTL/rate. On realtime, configure its restricted private `DATABASE_URL`, `NODE_ENV=production`, exact web HTTPS origin(s) in `REALTIME_ALLOWED_ORIGINS`, and optional log/pool/auth/validation settings. Let Railway supply `PORT`. Do not copy Better Auth or Google secrets to realtime. No additional database, Redis, volume or storage service is introduced.

Generate a realtime public domain under **Settings → Networking → Public Networking**, or attach your custom domain; use its HTTPS URL and matching target `PORT`. HTTPS Socket.IO uses secure WebSocket upgrades and HTTPS polling on the same endpoint. The browser's origin is the web domain, not the realtime domain. A public client URL change requires a Next.js rebuild. Verify `/ready` for deployment and `/health` for process diagnostics. Railway's [deployment health check](https://docs.railway.com/deployments/healthchecks) gates traffic switching and is not continuous uptime monitoring.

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

The suite executes the real migration and SQL against PostgreSQL: concurrent single-use redemption, row-lock expiry, atomic rate limiting beyond redemption, session expiry caps, all roles/bans, cascade deletion, indexed bounded cleanup, session renewal/revocation, least-privilege readiness and denied sensitive access. It also exercises actual Better Auth cookies through ticket issuance and actual authenticated Socket.IO transports, upgrades, replay rejection, multiple tabs, trusted identity, session disconnection and database-outage health/readiness behavior.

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

The real browser checks anonymous rendering, one authenticated connection, polling/WebSocket upgrade, persistent client navigation, multiple tabs and independent sessions, fresh-ticket reconnection, realtime downtime without blocking web navigation, failed sign-out recovery, both successful sign-out controls, cross-tab account changes and polling fallback when upgrades are unavailable. Server room/socket inspection stays inside the Node harness through the existing server-construction API; no client diagnostic endpoint or public `window` socket is added.

## Testing with two accounts and troubleshooting

Use two separate browser profiles or private windows and sign into two test accounts through the unchanged UI. Each authenticated tab connects automatically through its provider. No console ticket request or manually exposed socket is needed. Never paste cookies, account passwords, tickets or private network captures into repository files, shell history, logs, issue comments or URLs. The disposable browser/integration suites demonstrate independent identities/sessions without committing credentials or revealing their tokens.

In DevTools Network, filter by `realtime/ticket` and `socket.io`. Verify a no-body same-origin ticket POST with `Cache-Control: no-store`, initial polling followed by a WebSocket upgrade, and no ticket in the transport URL. Do not share the ticket response or WebSocket handshake content. Navigate between the existing footer links to verify the same connection stays open without another ticket. Temporarily stop/restart realtime or use DevTools offline mode, then verify recovery issues a new ticket. Sign out through the navbar and account controls to verify immediate local/cross-tab transport cleanup; an independent profile remains connected. An account-level ban or role change affects stale connections on subsequent server validation.

| Symptom | Check |
| --- | --- |
| Ticket endpoint 401 | Sign in on the web origin; the session may be revoked/expired. |
| Ticket endpoint 403 | Exact `BETTER_AUTH_URL` Origin, same-origin request, active ban or unsupported role. |
| Ticket endpoint 429 | Respect `Retry-After`; tabs share one session allowance. |
| `AUTH_INVALID` | Obtain a fresh ticket; it may have expired or a previous attempt consumed it. |
| `AUTH_UNAVAILABLE` / readiness 503 | Database reachability, migration 004, restricted grants and bounded pool capacity. |
| Health 200 but readiness 503 | Process is running while authentication infrastructure is unavailable; this is intentional. |
| Trusted Origin still cannot connect | Origin is only a browser boundary; a fresh valid ticket is also required. |
| Polling works but upgrade fails | Check HTTPS URL, `/socket.io/`, proxy upgrade support and upgrade Origin. |
| Local port collision | Unset inherited `PORT`; use web 3000 and realtime 3001. |
| Environment edits have no effect | Restart realtime and check shell/Railway overrides; it loads `.env`, not `.env.local`. |
| Browser URL edits have no effect | Restart development web or rebuild production web; `NEXT_PUBLIC_REALTIME_URL` is embedded in the browser bundle. |
| Web works but no browser realtime connection | Check confirmed Better Auth session, public browser URL, HTTPS in production and exact realtime allowed web origin. |

## Next tickets and scaling

TS-RT-003 supplies authenticated user/session rooms and internal connection management. TS-RT-004 supplies the browser provider/hooks, fresh-ticket recovery and sign-out cleanup. Future tickets can add approved business contracts and UI, with authorization and missed-event recovery designed separately. PostgreSQL remains the source of truth for messages and unread counts; future `LISTEN/NOTIFY` can carry change notifications. TS-RT-008 is responsible for recovering missed business state after reconnection.

Keep one realtime replica initially. Multiple instances need a compatible Socket.IO adapter and careful transport routing; an adapter alone does not provide HTTP polling session affinity. Railway's current [scaling documentation](https://docs.railway.com/deployments/scaling) says sticky sessions are unsupported. Resolve that constraint before adding replicas with polling. Future work may introduce event-driven revocation and admission/rate controls, while privileged business operations must always authorize their own current data.
