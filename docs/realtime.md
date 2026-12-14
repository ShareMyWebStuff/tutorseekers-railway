# Realtime service

TS-RT-001 adds a dedicated Socket.IO service for connectivity infrastructure. It implements one public, harmless `system:ping` acknowledgement. Authentication and business events belong to later tickets.

## Architecture and existing application

The repository has one root npm package and two independent processes:

| Process | Local endpoint | Responsibility |
| --- | --- | --- |
| `tutorseekers-web` | `http://localhost:3000` | Next.js App Router, React, Better Auth, database access, API routes and UI |
| `tutorseekers-realtime` | `http://localhost:3001` | Node.js HTTP server, Socket.IO connections and `GET /health` |

The realtime process uses `node:http` directly. It starts without Next.js, PostgreSQL, `DATABASE_URL` or `BETTER_AUTH_SECRET`. The web process starts without the realtime service. Separate processes allow Railway to build, restart and deploy either service independently, and give long-lived connections a lifecycle separate from Next.js requests.

The existing web authentication initializes Better Auth and a `pg` pool lazily in `src/lib/auth.ts`. SQL migrations and PostGIS stay with the web/database deployment. At this baseline, `/messages` and `/lessons` are protected placeholder pages and the navbar unread badge is fixed at zero. There is no message persistence, notification implementation, PostgreSQL `LISTEN/NOTIFY`, SSE or polling to migrate. Existing authentication, pages and unread behavior are unchanged by this ticket.

```text
realtime/
  src/
    index.ts       # executable startup and process signals
    server.ts      # construction/listen/close for independent instances
    config.ts      # environment validation
    socket.ts      # origin enforcement and connectivity handler
    health.ts      # public health response
    shutdown.ts    # bounded cleanup
    logger.ts      # small structured operational logger
  tsconfig.json    # strict Node compilation, independent of Next.js
  tsconfig.test.json # strict checks for source, contracts and integration tests
shared/
  realtime/
    events.ts      # event names
    types.ts       # framework-independent contracts
    index.ts       # public contract exports
tests/
  realtime-*.test.ts
railway.realtime.json
```

Only `shared/realtime` is intended for future imports from browser code. Keep the HTTP server, configuration and all other `realtime/src` modules in the Node process. The web application does not import or connect to this service yet.

## Local development

Use Node.js 24 and npm. Start Docker Desktop or Docker Engine with Compose v2 for the existing web database, then run from the repository root:

```sh
npm ci
npm run setup:local
npm run dev:all
```

Open the web application at `http://localhost:3000` and health at `http://localhost:3001/health`. `setup:local` preserves existing `.env` values; a newly created `.env` includes the realtime defaults. Existing `.env` files do not need changing for the default realtime setup. Never replace a working `.env` with the example file.

| Command | Behavior |
| --- | --- |
| `npm run dev` | Start only Next.js on port 3000 |
| `npm run realtime:dev` | Start only realtime on port 3001 with Node's watch mode and `tsx` |
| `npm run dev:all` | Start both watchers; Ctrl+C stops both, and either process exiting stops its peer |
| `npm run realtime:typecheck` | Check the strict Node service, shared contracts and integration tests |
| `npm run realtime:test` | Run the realtime tests with Node's test runner and real Socket.IO clients |
| `npm run realtime:build` | Compile the service and shared modules to `dist/realtime/` |
| `npm run realtime:start` | Run compiled JavaScript without `tsx` or other development tooling |

The realtime development and production commands use Node's `--env-file-if-exists=.env`, matching the existing database scripts. Shell and Railway variables take precedence over `.env`. Next.js keeps its own `.env*` loading behavior; use root `.env` for values intended for both local processes. Realtime does not expand variable references such as `$OTHER_VARIABLE` in `.env`.

An inherited shell `PORT` takes precedence over `REALTIME_PORT`. Unset it locally before running both services so Next.js uses 3000 and realtime uses 3001. Realtime refuses port 3000 outside production to catch accidental conflicts. To select another local realtime port, change `REALTIME_PORT` and update `NEXT_PUBLIC_REALTIME_URL` to match. Port conflicts fail startup with a nonzero exit rather than silently choosing a different port.

The realtime service can be developed without Docker: run `npm run realtime:dev` alone. Docker and auth configuration are needed when exercising the existing database-backed web features.

## Environment reference

| Variable | Local value/default | Production requirement and scope |
| --- | --- | --- |
| `NODE_ENV` | Unset means `development` for realtime | Set `production` on the realtime Railway service. Accepted values are `development`, `test`, `production`. |
| `PORT` | Usually unset | Railway supplies the listening port; highest precedence. |
| `REALTIME_PORT` | `3001` | Fallback if `PORT` is absent; production requires an explicit port from one of these variables. |
| `REALTIME_ALLOWED_ORIGINS` | `http://localhost:3000` | Required in production: comma-separated exact browser HTTP(S) origins, for example `https://tutorseekers.example,https://www.tutorseekers.example`. |
| `REALTIME_LOG_LEVEL` | `info` | Optional: `debug`, `info`, `warn`, `error`. Use `info` normally. |
| `NEXT_PUBLIC_REALTIME_URL` | `http://localhost:3001` | Web-service value for a future client integration, for example `https://realtime.example`. It is unused by this ticket and is not server configuration. |

Ports must be decimal integers from 1 through 65535. The development fallback of 3001 is not used in production. Allowed origins must contain a scheme and host, with an optional port; paths, credentials, query strings, fragments, wildcard entries and `null` origins are rejected. An optional trailing slash is normalized. A malformed or empty configured value fails startup; omitted origins use the local default only outside production.

`DATABASE_URL`, `BETTER_AUTH_SECRET`, OAuth credentials and other web secrets are not required by or shared with the realtime process. Do not add secrets to any `NEXT_PUBLIC_*` variable: Next.js treats those variables as browser-visible build configuration. Keep `NODE_ENV=development` out of shared `.env` so it does not interfere with `next build`; the example documents it as a comment.

## Event contract and security boundary

`shared/realtime/index.ts` exports `ClientToServerEvents`, `ServerToClientEvents`, `InterServerEvents`, `SocketData` and the ping acknowledgement type. The Socket.IO server and integration client use these event maps as generics. Shared files have no dependency on Next.js, React, the HTTP server, authentication or the database.

The only application event is:

```text
client -> system:ping(acknowledge)
server -> acknowledge({ success: true, timestamp: Date.now() })
```

`timestamp` is Unix time in milliseconds. There is no user ID, role, connection list, room list, notification data or message content in the response. No business event handlers, custom room subscriptions or client broadcast handlers are registered. The default Socket.IO connection ID is transport metadata, not an application identity. Unknown events cannot access data or relay events to another client.

The server uses the standard `/socket.io/` path and supports WebSocket and HTTP long-polling, including polling-to-WebSocket upgrades. Exact origin checks cover Socket.IO handshakes, polling requests and WebSocket upgrades; CORS alone would not protect a WebSocket. Requests without an `Origin` header are rejected for both transports, including non-browser clients. A test or command-line Socket.IO client must explicitly supply an allowed Origin. This restriction does not apply to `/health`.

Origin checks are a browser boundary, not authentication: non-browser clients can supply an Origin. Do not build privileged behavior on an origin check, `socket.id`, handshake `auth`, client-supplied user IDs or roles. Cookies and auth payloads are not interpreted in this ticket. Future authenticated sessions and server-authorized rooms must be added before any private data or business functionality is exposed.

Incoming Socket.IO messages are limited to 16 KiB. Heartbeats use a 25-second interval and a 20-second timeout; namespace connection and transport upgrade timeouts are 10 seconds. This service is not an upload endpoint; attachments, images and video will use suitable storage infrastructure in a later ticket.

Future event names should use `resource:action`, for example `message:created`, `message:read`, `message:unread-count`, `notification:created`, `presence:changed`, `typing:started`, `typing:stopped`, `lesson:updated`. These names are proposals only; no contracts or handlers for them exist yet.

## Health, logging and shutdown

```sh
curl http://localhost:3001/health
```

`GET /health` returns HTTP 200 with `Content-Type: application/json` and a body shaped like:

```json
{
  "status": "ok",
  "service": "tutorseekers-realtime",
  "uptime": 123,
  "timestamp": "2026-12-14T12:00:00.000Z"
}
```

The endpoint requires neither authentication nor a database and exposes no environment values or client details. Unknown HTTP routes return 404. While shutdown is in progress, health returns 503 if a request can still be served; once the listener closes it is unavailable.

Logs are structured JSON operational events. Startup, listening, validation failures, server errors and shutdown are logged at suitable levels. Connection/disconnection diagnostics are available at `debug` to keep production logs small. Logs omit cookies, tokens, passwords, database URLs, full request headers, payloads and user details. Configuration validation errors name the invalid setting without echoing its value.

SIGINT and SIGTERM initiate an idempotent shutdown: mark the service as stopping, reject new connections, disconnect active sockets and close the HTTP listener. A five-second deadline bounds cleanup and force-closes remaining network resources. Normal shutdown exits successfully; exceeding the deadline logs an error and exits unsuccessfully after releasing those resources. Signal handlers are installed only by the executable entry point, so tests can construct and dispose of multiple servers without adding process handlers.

## Production build

From the repository root:

```sh
npm ci
npm run realtime:typecheck
npm run realtime:build
npm run realtime:start
```

Supply `NODE_ENV=production`, an explicit port and `REALTIME_ALLOWED_ORIGINS` through the deployment environment before starting. The start script runs `dist/realtime/realtime/src/index.js`; the same output tree contains the compiled shared modules. Production starts need only Node.js and installed runtime dependencies, not `tsx` or the TypeScript compiler. Build output is ignored by Git. The web service retains `npm run build` and `npm start` and has no dependency on the realtime build.

## Railway deployment

Create a second application service from this same repository; do not replace the web service. Both services use repository root `/`, the same root `package.json` and `package-lock.json`, and Node.js 24 from `engines.node`.

Railway's current [Infrastructure as Code documentation](https://docs.railway.com/infrastructure-as-code) says new services cannot opt into legacy `railway.json`/`railway.toml` Config as Code. Legacy files stop being read on **1 January 2027**. Configure a new realtime service through its dashboard as below. `railway.realtime.json` is a schema-validated legacy/reference manifest; it does not automatically configure a new service. No Railway resources are created or changed by this repository change.

| Setting | `tutorseekers-web` | `tutorseekers-realtime` |
| --- | --- | --- |
| Repository | Existing `ShareMyWebStuff/tutorseekers-railway` | Same repository and intended deployment branch |
| Root directory | `/` | `/` |
| Build command | `npm run build` | `npm run realtime:build` |
| Start command | `npm start` | `npm run realtime:start` |
| Pre-deploy command | Retain `npm run db:migrate` | Leave empty; no migrations |
| Health check | Retain existing web setting | `/health`, timeout 30 seconds |
| Initial replicas | Retain existing setting | 1 in a single region |
| Restart policy | Retain existing setting | On Failure, maximum 10 retries |
| Draining period | Retain existing setting | 10 seconds, longer than the service's 5-second shutdown bound |

1. In the existing Railway project, create a new service from the GitHub repository and name it `tutorseekers-realtime`. Leave the existing web/database services and their variables intact. Use root `/`, install with the lockfile (`npm ci`) and keep development dependencies available during the TypeScript build.
2. Set the realtime service's build, start, health, replicas, restart and draining settings from the table. Keep Pre-deploy Command empty. Do not attach a database or volume to realtime and do not copy the web service's auth or database secrets.
3. On realtime, set `NODE_ENV=production`, `REALTIME_ALLOWED_ORIGINS` to the exact public HTTPS origin(s) of the web service, and `REALTIME_LOG_LEVEL=info`. Let Railway supply `PORT`; it overrides `REALTIME_PORT`. Do not set the allowlist to the realtime service's own domain unless that domain actually serves the browser application.
4. In realtime **Settings -> Networking -> Public Networking**, generate a public domain or attach a custom domain. Railway's [public networking](https://docs.railway.com/networking/public-networking) supplies HTTPS certificates. Point the public networking target port at the service's `PORT`. HTTPS Socket.IO URLs use secure WebSocket (`wss`) when upgraded and HTTPS for polling; no separate TCP proxy or WebSocket port is needed.
5. Optionally set `NEXT_PUBLIC_REALTIME_URL=https://<realtime-public-domain>` on the **web service** for the later client ticket. It contains no secret, is unused now, and future Next.js client usage will require a web rebuild when the URL changes.
6. Deploy realtime and request `https://<realtime-public-domain>/health`. Railway's [health check](https://docs.railway.com/deployments/healthchecks) uses `PORT` and gates deployment readiness; it is not continuous uptime monitoring. Verify a permitted client and a rejected origin using the integration approach below.

For a legacy service that still supports Config as Code, explicitly select **Railway Config File** `/railway.realtime.json` on the realtime service only. This is a repository-absolute path, independent of Root Directory, as described in [Railway build configuration](https://docs.railway.com/builds/build-configuration). The manifest uses the current [Railway JSON schema](https://railway.com/railway.schema.json) and contains no pre-deploy command. Its values override equivalent dashboard settings on supported legacy deployments. Do not select this path on the web service, and do not rename it to the auto-detected root `railway.json`. Migrate legacy config before the cutoff; this ticket does not introduce project-wide IaC or manage live infrastructure.

Optional independent watch paths can be set on each service. Patterns are repository-root-relative even when a Root Directory is set. Include shared files and both package manifests so dependency or contract changes redeploy the affected service:

| Service | Suggested watch paths, one per line |
| --- | --- |
| Realtime | `/realtime/**`, `/shared/realtime/**`, `/package.json`, `/package-lock.json`, `/railway.realtime.json` |
| Web | `/src/**`, `/public/**`, `/db/**`, `/scripts/migrate.mjs`, `/shared/realtime/**`, `/package.json`, `/package-lock.json`, `/next.config.ts`, `/tsconfig.json`, `/postcss.config.*` |

Review these lists when adding build inputs. Watch paths only control deployment triggers; they do not determine what is included in a build.

## Automated validation and integration clients

```sh
npm run lint
npm test
npm run realtime:typecheck
npm run realtime:test
npm run realtime:build
npm run build
```

The realtime tests use the existing Node.js test runner, ephemeral ports and real `socket.io-client` connections. They cover environment validation, health and unknown routes, both transports' origin enforcement, ping acknowledgements, independent clients, absence of application rooms/broadcasting/private data, shutdown and connection cleanup. Cleanup is registered even when assertions fail. `npm test` includes these tests alongside the existing authentication and database reset regressions.

For a manual connectivity check from the repository root while the service is running, this Node command connects with an allowed origin, sends the only application event and closes its socket:

```sh
node -e "const {io}=require('socket.io-client');const s=io('http://localhost:3001',{extraHeaders:{Origin:'http://localhost:3000'},reconnection:false,timeout:5000});s.on('connect',()=>s.timeout(5000).emit('system:ping',(error,reply)=>{console.log(error?'ping failed':reply);s.close();process.exitCode=error?1:0}));s.on('connect_error',()=>{console.error('connection rejected');s.close();process.exitCode=1})"
```

Use the deployed HTTPS URL and its configured web origin for a Railway check. Replace the Origin with `https://untrusted.example` to verify rejection. `socket.io-client` is a development dependency for integration testing; production does not use it or open browser connections.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Configuration validation fails | Check the named variable, exact HTTP(S) origins and numeric port. Production requires an explicit port and allowlist. |
| Port in use or local services collide | Stop the other listener; unset shell `PORT` locally; reserve 3000 for Next.js and 3001 for realtime. |
| `/health` works but Socket.IO is rejected | Compare the browser's exact Origin (scheme, host, port) with `REALTIME_ALLOWED_ORIGINS`. Missing Origin is intentionally rejected, including Node clients. |
| HTTP polling works but upgrades fail | Check the public HTTPS URL, `/socket.io/` path and proxy WebSocket support; origin validation applies to the upgrade too. |
| Browser mixed-content error | Serve both sites over HTTPS in production and use the realtime HTTPS URL. |
| Railway health check fails | Check `PORT`, build/start overrides, compiled entry, service logs and `/health`; the server binds to `0.0.0.0`. |
| Railway starts Next.js in the realtime service | Explicitly set the realtime build/start commands rather than relying on root package detection. |
| Editing `.env` has no effect | Restart the realtime process and inspect shell/Railway overrides. Realtime loads root `.env`, not Next.js-specific `.env.local`. |
| Connection logs are absent | Set `REALTIME_LOG_LEVEL=debug` temporarily. Do not log cookies, tokens or private payloads. |

## Next tickets and scaling

The next authentication ticket can add Better Auth session verification to the connection boundary, populate server-owned `SocketData` and authorize rooms. Until that is implemented, expose only connectivity and health checks. Do not treat origin validation as proof of a logged-in account.

PostgreSQL will remain the source of truth for messages and unread counts. A future ticket can use PostgreSQL `LISTEN/NOTIFY` to notify realtime of committed changes; it should fetch authoritative data and define reconnect/recovery behavior instead of treating notifications as durable storage. No database listener or schema change is implemented here.

Keep one realtime replica initially. An in-memory Socket.IO adapter cannot coordinate business events across processes; Redis or another compatible adapter may be needed for multiple instances. HTTP long-polling also needs session affinity: an adapter alone does not solve transport routing. Railway's current [scaling documentation](https://docs.railway.com/deployments/scaling) says its load balancer has no sticky-session support, so resolve that constraint before enabling multiple replicas with polling. Future scaling must also cover authenticated reconnects, missed events, admission/rate limits and deployment draining. None of those integrations are part of TS-RT-001.
