# TutorSeekers

After migrating through 048, follow [PostgreSQL runtime role provisioning](docs/database-role-provisioning.md) on the migration service. Use `npm run db:roles:plan`, review any missing or excessive access, then run `npm run db:roles:apply -- --confirm` and `npm run db:roles:verify`. Keep the owner URL separate from both runtime logins and run the service preflights.

Optional group-message spam and content controls default disabled. Apply migration
034 and 035 before enabling spam enforcement consistently across all web instances. See
the [TS-CHAT-019 operational handover](docs/ts-chat-019-handover.md) for settings,
bounded metadata cleanup, detection limitations and rollback.

TutorSeekers runs on Next.js with Better Auth and PostgreSQL with PostGIS. The navbar shows **Sign In** for visitors and **Dashboard**, **Messages**, **Lessons** and **Sign Out** for signed-in members. Messages displays the member's actual unread message total, updates across authenticated tabs/devices, and shows **99+** for totals above 99 while retaining the exact accessible count. `/messages` provides the protected messaging workspace, while `/lessons` remains a protected placeholder. By default, Google or email/password authentication opens `/dashboard`, a protected summary of the member's name, email and account type. Signed-in visits to `/` also open the dashboard. **Manage account** opens `/account` for account details and connecting Google.

A separate Node.js Socket.IO process authenticates connections using short-lived, single-use tickets issued by the existing Better Auth web application and atomically consumed in PostgreSQL. A persistent React provider opens one connection per authenticated browser tab, obtains a fresh ticket for every attempt and closes immediately on sign-out or account changes. Authenticated connections join server-managed user and session rooms. One dedicated PostgreSQL listener receives committed access and messaging signals, validates current database state, removes revoked connections and sends authorized user rooms minimal change notifications. Browsers fetch current counts, conversation summaries and incremental history through the authenticated HTTP API; socket events never contain message bodies or subjects. The web and realtime processes build and run independently, and HTTP messaging remains usable during realtime outages. See [the realtime guide](docs/realtime.md) for transactional publishing, recovery, permissions, provider hooks, tests and deployment.

TS-MSG-001 provides the messaging schema and permission foundations; TS-MSG-003 adds the authenticated HTTP API/workspace and TS-MSG-004 corrects archive restoration and Unread filtering. TS-RT-006 adds the live global unread badge. TS-RT-007 adds incoming conversation history, previews, ordering and personal read/archive synchronization across devices, while preserving drafts and older-history reading position. Existing members are not automatically verified or enabled; a guarded explicit local fixture supplies fictional eligible accounts for testing. See [the messaging guide](docs/messaging.md) for API contracts, supervision, local logins, keyboard use, retention decisions and isolated tests.

TS-RT-007A corrects selected-conversation refresh races during filtering, keeps every conversation reachable through a bounded bidirectional inbox window, and synchronizes direct-block/closure reply permissions across devices. Migration 010 adds targeted reply-capability notifications without changing read-access policy or existing records. See the [TS-RT-007A corrective handover](docs/ts-rt-007a-handover.md) for acceptance evidence, migration ordering and rollback. The [TS-RT-007 handover](docs/ts-rt-007-handover.md) and [TS-RT-006 handover](docs/ts-rt-006-handover.md) retain the earlier implementation evidence.

TS-RT-007B revalidates up to 20 local reply drafts independently of the selected conversation, inbox search, archive and pagination window. Complete read-access loss erases the affected draft and submission identifier permanently; reply-only restrictions preserve it. Pending permission checks hide the draft and disable submission, and durable participant access generations detect revocation even after rapid restoration or an offline gap. Draft bodies remain in session memory only. See the [TS-RT-007B corrective handover](docs/ts-rt-007b-handover.md) for reproduction, acceptance evidence and migration 011 deployment requirements.

TS-RT-007C separates draft permission retries from conversation reconciliation. A slow or rate-limited draft check cannot delay the selected conversation's authoritative access check. The existing coordinator has two bounded operation lanes with independent retry deadlines; unresolved own-access checks temporarily protect private history while preserving authorized state in memory. The [TS-RT-007C handover](docs/ts-rt-007c-handover.md) records the privacy reproduction, browser lifecycle investigation and validation. No migration or deployment configuration change is required.

TS-RT-009 adds ephemeral typing indicators to direct and supervised conversations through the existing authenticated connection. Current reply permissions govern sending and visibility, multiple devices aggregate into one participant indicator, and independent expiry removes abandoned activity. Typing does not save drafts, change unread state or enter durable recovery. See the [typing handover](docs/ts-rt-009-handover.md) and [typing performance evidence](docs/messaging-typing-benchmark.md).

TS-RT-010 adds optional **Online**, **Away** and **Offline** indicators for eligible adults who explicitly enable **Show when I’m online** in account Privacy settings. Sharing defaults to off, and only current authorised communicating participants can see it. Under-18 members can see an eligible adult’s shared status in an authorised conversation but never publish their own. Hidden or unconfirmed status displays nothing. Presence uses the same connection, preserves messaging and recovery behavior, and records no activity history. See the [presence handover](docs/ts-rt-010-handover.md) and [presence performance evidence](docs/messaging-presence-benchmark.md).

TS-RT-011 adds **Sent**, **Delivered** and optional **Read** feedback for outgoing messages in currently authorised adult direct conversations. Delivered requires acknowledgement of actual full bodies applied by the recipient; online status and socket notification delivery are insufficient. **Send read receipts** defaults to off and is independent of presence. Enabling it cannot disclose earlier private reads. Supervised conversations and ineligible accounts publish no public receipts. The existing private read cursor and unread badge continue to work. See the [receipt guide](docs/messaging.md#message-delivery-and-optional-read-receipts), [handover](docs/ts-rt-011-handover.md) and [benchmark](docs/messaging-receipts-benchmark.md).

TS-RT-012 adds optional **Browser notifications** for trusted eligible adults, with an explicit account opt-in and separate device permission. Notifications contain only generic TutorSeekers wording. An encrypted subscription registry and transactional message outbox feed a bounded processor in the existing realtime process; a separate database pool keeps provider delays independent of Socket.IO authentication and ordinary messaging. The feature defaults to disabled and never infers Delivered or Read from a push. Apply additive migration 015 before enabling it, then configure the separate web/processor variables and narrow processor grants. See the [browser notification guide](docs/browser-push-notifications.md) for configuration, platform limits, ownership, retention, deployment and rollback. Browser matrix and performance results belong to the task handover; no production deployment is implied.

TS-RT-013 adds optional **Email notifications** for trusted eligible adults with a verified account email address. New incoming messages that remain privately unread become due after 15 minutes by default; one recipient batch consolidates conversations, with a default 60-minute interval and three notifications per rolling 24 hours. Email consent defaults off and is independent of browser push, presence and public read receipts. Reading on another device before dispatch prevents pending email; successful push alone does not. The existing realtime process hosts a separate bounded email processor, using durable PostgreSQL work and Resend idempotency without sending inside a message transaction. Emails contain generic HTML/plain text, not message or sender details. Apply additive migration 016 for the current web application. See the [email operational guide](docs/message-email-notifications.md) and [TS-RT-013 handover](docs/ts-rt-013-handover.md) for configuration, safeguarding, retries, verified webhooks, capture-only development and validation boundaries. No real email delivery or production deployment is implied.

TS-RT-014 adds bounded slow-consumer handling, private aggregate web/realtime observability, web health probes and a reusable isolated performance framework. See the [architecture and historical coverage](docs/realtime/architecture.md), [repeatable performance tests](docs/realtime/performance-testing.md), [actual measured results](docs/realtime/performance-results.md), [production readiness requirements](docs/realtime/production-readiness.md) and [operational runbook](docs/realtime/runbook.md). Configured load targets are distinct from demonstrated capacity.

TS-CHAT-001 introduced separate chat-room database, ownership, membership, permission, ordering, read-state and audit foundations through additive migration 017. That foundation introduced no chat UI or public API. It reuses existing authentication and protected identities while preserving private messaging. See the [current chat room architecture and local verification](docs/chat-rooms.md) and the historical [foundation handover](docs/ts-chat-001-handover.md).

TS-CHAT-001A corrects individual blocking, historical-author visibility, durable moderation authority, voluntary departures and draft admission through additive migration 018. Read cursors use shared room locks and serialize on their own membership. See the historical [corrective handover](docs/ts-chat-001a-handover.md) for reproduced defects, migration requirements, permission parity, before/after contention and validation evidence. Its corrections remain prerequisites for administrator management.

TS-CHAT-002 adds **Dashboard → Administration → Manage chat rooms** for currently authorised administrators, with protected `/admin/chat-rooms` pages and `/api/admin/chat-rooms` operations. Administrators can create platform rooms as drafts or explicitly publish them, edit configuration, oversee tutor-owned room metadata, manage lifecycle and review audit history. Fresh session/database authority, session-scoped requests, version checks, transactional capacity checks and durable per-creator creation UUIDs protect these operations. Additive migration 019 supplies creation-request persistence and separate administrator rate budgets; no dependencies or services are added. Administrator access does not enrol anyone or expose message bodies. Member-facing Chat Rooms navigation, participation and group transport remain deferred. See the [administrator guide](docs/chat-room-administration.md) and [TS-CHAT-002 handover](docs/ts-chat-002-handover.md) for instructions and actual validation evidence.

TS-CHAT-003 adds **Dashboard → My Teaching Rooms** for currently verified adult tutors with enabled messaging and no applicable account restriction. The four `/tutor/chat-rooms` pages and `/api/tutor/chat-rooms` operations create and manage only the current tutor's rooms. Ownership is assigned by the server; another tutor's and platform rooms are concealed. Private drafts are the default, and explicit publication preserves visibility. The compulsory owner occupies one membership slot, including in drafts; tutor capacity defaults to 30 and never exceeds 100. Administrator suspension allows only a minimal owner-safe summary and cannot be reversed by the tutor. Additive migration 020 supplies separate durable tutor creation requests and read/write budgets, while distinct session scopes protect retained forms. No message bodies or administrative audit details enter tutor management. See the [tutor guide](docs/tutor-room-management.md) and [TS-CHAT-003 handover](docs/ts-chat-003-handover.md) for instructions and current validation status. Invitations, approval workflows, live group messaging and video lessons remain later features.

## Run locally

Use Node.js 24 and start Docker Desktop or Docker Engine with Compose v2. From the repository root, run:

```sh
npm ci
npm run setup:local
npm run dev:all
```

Open http://localhost:3000/account. Setup creates a private `.env` with a random database password and auth secret, starts PostgreSQL 17 with PostGIS, waits for it to accept connections and applies the migrations. Re-running setup preserves the existing environment and database. If you already have a custom `.env`, use `.env.example` for the variable names. Keep the same database password when reusing a volume.

Realtime runs at http://localhost:3001 with process health at http://localhost:3001/health and readiness at http://localhost:3001/ready. It requires `DATABASE_URL`; ordinary readiness checks authentication/messaging/privacy/receipt foundations and, when chat tables exist, the current chat notification/moderation/posting prerequisites, narrow grants and a working PostgreSQL notification subscription. Apply all pending repository migrations for the full web application; run the [deployment preflight and controlled rollout procedure](docs/chat-production-deployment.md). Optional push and email use their separate processor grants and http://localhost:3001/push/ready or http://localhost:3001/email/ready without changing Socket.IO readiness. Both channels remain disabled until explicitly configured. Realtime never needs Better Auth or Google secrets. `npm run dev` still starts only Next.js, and `npm run realtime:dev` starts only realtime. Ctrl+C in `dev:all` stops both processes. Existing `.env` values are preserved. On an existing database, run `npm run db:migrate` without resetting data and apply the [restricted realtime grants](docs/realtime.md#database-permissions) and the enabled channel's documented grants.

| Command | Purpose |
| --- | --- |
| `npm run db:up` | Start local PostGIS on `127.0.0.1` at `POSTGRES_PORT` (default `5432`) |
| `npm run db:down` | Stop and remove the container while retaining its data |
| `npm run db:migrate` | Apply pending SQL migrations to `DATABASE_URL` |
| `npm run db:reset` | Delete the local database's public schema and all its data, then rerun every migration |
| `npm run lint` and `npm run build` | Check the application |
| `npx tsc --noEmit` | Check TypeScript |
| `npm test` | Run authentication, database reset and realtime regressions with Node's test runner |
| `npm run realtime:typecheck` | Check strict realtime server and shared event types |
| `npm run realtime:client:typecheck` | Check browser controller, React hooks and browser/component tests |
| `npm run realtime:test` | Run realtime configuration, HTTP, Socket.IO and lifecycle tests |
| `npm run realtime:test:db` | Run guarded real PostgreSQL authentication, notification, transaction and recipient-isolation tests with an explicitly configured disposable database |
| `npm run realtime:test:browser` | Run real installed Chromium/Edge against a production web build and an explicitly configured disposable database; see the realtime guide |
| `npm run realtime:benchmark` | Compare the historical and indexed session schedulers using simulated connections and three-run medians |
| `npm run realtime:build` | Compile the independent realtime service and shared modules |
| `npm run realtime:start` | Start compiled realtime JavaScript |
| `npm run messaging:typecheck` | Check messaging server modules, fixtures, database tests and benchmark types |
| `npm run messaging:test` | Run messaging policy, validation and database-fixture safeguard tests |
| `npm run messaging:test:db` | Run serialized isolated real PostgreSQL messaging schema, access, read-state and concurrency tests |
| `npm run messaging:benchmark` | Opt-in guarded 1,000-member / 10,000-conversation / 100,000-message query benchmark |
| `npm run messaging:seed:local` | Explicit guarded fictional accounts in an approved local development database; see the messaging guide |
| `npm run messaging:test:browser` | Installed Edge/Chromium messaging workflows and fictional desktop/mobile screenshots |
| `npm run messaging:test:live` | Actual Next.js, Socket.IO and PostgreSQL conversation/badge flows, burst measurements, privacy, devices, outages and five widths |
| `npm run messaging:test:typing` | Real authenticated direct/supervised typing, devices, safeguarding, expiry, accessibility and responsive regressions |
| `npm run messaging:benchmark:typing` | Bounded ephemeral typing workloads and isolated PostgreSQL authorisation measurements |
| `npm run messaging:test:presence` | Real authenticated opt-in presence, privacy, devices, visibility, expiry and responsive regressions |
| `npm run messaging:benchmark:presence` | Bounded in-memory presence workloads and isolated batched PostgreSQL authorisation measurements |
| `npm run messaging:test:receipts` | Real authenticated delivery, private/read-sharing races, devices, recovery and responsive receipt checks |
| `npm run messaging:benchmark:receipts` | Guarded exact-coverage, coalescing, batch-projection, recovery and storage measurements |
| `npm run messaging:test:push` | Real browser permission, production service worker and authenticated push workflows using a controlled encrypted receiver |
| `npm run messaging:benchmark:push` | Guarded durable-job, consolidation, retry, lease, cleanup and metadata-query measurements; no external provider delivery |
| `npm run messaging:test:email` | Real authenticated email preference, privacy and sign-in-return browser workflows against guarded disposable databases; no real emails |
| `npm run chat:typecheck` | Check chat domain, administrator/tutor operations, fixtures and database-test types |
| `npm run chat:test` | Run chat policy, validation, administrator/tutor HTTP/form, benchmark guard and fixture safeguard units |
| `npm run chat:test:db` | Run serialized isolated PostgreSQL chat, administrator/tutor, migration and concurrency tests |
| `npm run chat:test:admin` | Real authenticated administrator browser scenarios A–O against the built application and guarded disposable PostgreSQL fixtures |
| `npm run chat:test:tutor` | Real authenticated tutor browser scenarios A–S, ownership/session boundaries, responsive states and reflow against guarded disposable PostgreSQL fixtures |
| `npm run chat:test:typing` | Real authenticated room typing consent, safeguarding, lifecycle, responsive layouts and controlled 3/10/25/50-account workloads against disposable PostgreSQL fixtures |
| `npm run chat:seed:local` | Explicit fictional chat fixtures in the separate guarded local development database |
| `npm run chat:benchmark` | Existing guarded chat foundation query benchmark |
| `npm run chat:benchmark:contention` | Existing bounded room cursor/writer contention measurements |
| `node --import tsx benchmarks/chat-room-administration.ts` | Administrator benchmark; defaults to 100 rooms and 1,000 memberships, with reports under `dist/chat-room-administration/` |
| `node --import tsx benchmarks/chat-room-tutor-management.ts` | Guarded tutor-owned query measurements; defaults to 100 rooms and 1,000 memberships, with fixed-owner controls and reports under `dist/chat-room-tutor-management/` |

The PostgreSQL messaging alias now serializes its existing test files with `--test-concurrency=1`, matching chat/realtime scheduling in the bounded 512 MiB verification environment. Assertions remain in place; this scheduling change alone is not a passing result. Current-ticket validation and regression outcomes are recorded in the TS-CHAT-003 handover.

The named Docker volume `tutorseekers_postgis_data` is mounted at `/var/lib/postgresql/data`. Deleting that volume erases the local accounts and sessions.

To start again with an empty local database, run `npm run db:reset` while the database is running (`npm run db:up`). It uses `DATABASE_URL` from your environment or `.env` and only accepts `localhost`, `127.0.0.1` or `::1`; production and Railway environments are refused. The command clears the public schema, including accounts, sessions and migration history, then reruns all migrations, recreating PostGIS. Reset and migration replay run in one transaction, so a migration failure restores the previous schema and data. The database container, volume and `.env` are retained.

If PostgreSQL reports that the `postgis` extension is unavailable, `DATABASE_URL` may point to a plain PostgreSQL server. Use this project's `postgis/postgis` service, database name `tutorseekers` and user `tutorseekers`, with the password from `POSTGRES_PASSWORD`. If another project already uses port `5432`, choose a free `POSTGRES_PORT` (for example `55433`) and use the same port in `DATABASE_URL`, then run `npm run db:up` and `npm run db:migrate`. An existing shell-level `DATABASE_URL` overrides `.env`. Restart `npm run dev` after changing the connection.

## Google authentication

Google is optional. Without both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, Google controls are hidden and email/password registration and sign-in remain available. These credentials are server-side variables; do not prefix them with `NEXT_PUBLIC_` or commit real credentials. The example environment file intentionally leaves them empty. Google documents its [Web application client setup](https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid) and [server-side callback requirements](https://developers.google.com/identity/protocols/oauth2/web-server).

1. In Google Cloud Console, select or create a project and configure its Google Auth Platform consent screen, including the app name, audience and contact details. For an external app in testing, add the Google accounts that will try the app as test users. Follow Google's publishing requirements before opening access to other accounts.
2. Create an OAuth client with application type **Web application**. Set the authorized JavaScript origins to `http://localhost:3000` and the exact public production origin used by `BETTER_AUTH_URL`. Under **Authorized redirect URIs**, add `http://localhost:3000/api/auth/callback/google`. Also add the actual production origin followed by `/api/auth/callback/google`; for example, if `BETTER_AUTH_URL=https://your-domain.example`, use `https://your-domain.example/api/auth/callback/google`. Replace the example domain with the deployed domain. Each URI must match the protocol, hostname, port and path exactly.
3. Put the client ID and secret in the local `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Keep `BETTER_AUTH_URL=http://localhost:3000` locally. Add the credentials to the Railway **web service** variables as well, with `BETTER_AUTH_URL` set to that service's exact public HTTPS origin. Separate OAuth clients may be used for development and production.
4. Restart the local server after editing `.env`, and redeploy the Railway web service after changing its variables. Authentication initializes lazily and retains its configuration for the running process. Builds do not require Google credentials or a live database.

**Continue with Google** authenticates once. New members receive a **Tutor** account and ordinarily go to their dashboard. Notification links preserve only the fixed Messages or account-notification-settings destination through sign-in; arbitrary callback URLs are not accepted. Google supplies their name and email. Returning members retain their saved account ID and role.

For email/password registration, choose **Create an account** and enter your name, email and password once. Registration creates a **Tutor** account, signs you in automatically and opens your dashboard. Email/password sign-in remains for existing accounts: invalid credentials never create an account or silently switch to registration. Switching between the sign-in and registration screens carries the email in memory and clears the password.

Existing email/password members should sign in with their password first, then choose **Connect Google** on their account page. Use a Google account with the same email address. Better Auth verifies the provider response and performs an explicit authenticated connection; it does not automatically merge accounts based on matching email. Connecting retains the existing user ID, role and associated data. A Google identity already connected to another member, or one with a different email address, cannot be connected to the current account. Once connected, either the password or Google can be used to sign in.

If Google reports `redirect_uri_mismatch`, check the exact callback URI and `BETTER_AUTH_URL`. If access is restricted while the consent screen is in testing, add the account as a test user. After cancellation or an expired callback, return to the account page and start a fresh attempt. If sign-in says the account needs connecting, sign in with the existing password and use **Connect Google**.

## Account roles

Each account has one role. All new Google and email/password accounts default to **Tutor**, enforced by the server and the database default. Registration does not offer an account-type choice, and the former account setup endpoint has been removed. Run `npm run db:migrate` when updating an existing installation: migration 003 converts unfinished `pending` accounts to **Tutor**, while preserving established account types and Admin roles.

Ordinary sign-in and account linking retain the saved role. **Admin** can manage accounts, sessions and roles through Better Auth's authenticated admin API. Public registration cannot create an Admin or select a different role. Tutor vetting, authentication verification emails and guardian–student linking remain separate workflows; message email notifications do not verify an account or alter its role.

To provision the first Admin, register and sign in to your own account. Open **Manage account** from the dashboard and copy the **Account ID**. From a trusted terminal connected to the intended database, run:

```sh
npm run admin:grant -- YOUR_ACCOUNT_ID
```

Refresh the account page to see the role. For a live site, run this command in the Railway web service's shell so it uses the private database connection. No default Admin account or password is seeded.

With all pending repository migrations applied, open **Dashboard → Administration → Manage chat rooms**. Create **General Chat**, **Mathematics**, **Science**, **English**, **Exam Preparation** and **Tutors' Lounge** deliberately as drafts, review their configuration, then publish individually. Recommended initial settings are public visibility and eligible adults, except Tutors' Lounge requires verified adult tutors. Follow the [six-room setup instructions](docs/chat-room-administration.md#database-and-local-setup); migrations do not create production rooms or grant memberships. Locking, unlocking and restoration to Active or Locked recheck current owner eligibility, expiry and supported audiences. Review the current [TS-CHAT-003 handover](docs/ts-chat-003-handover.md) and historical [administrator handover](docs/ts-chat-002-handover.md) before a readiness or deployment decision.

Eligible tutors open **Dashboard → My Teaching Rooms → Create room**, enter the room name/settings and choose **Save as draft** or deliberately confirm **Create and publish**. Visibility remains private unless changed. Their list is bounded to 20 and includes only their own rooms; active membership counts include the owner and exclude suspended-room details. UTC expiry is explicit, and an untouched existing expiry preserves its exact stored fractional timestamp during unrelated edits. Use the [guarded fictional-account instructions](docs/tutor-room-management.md#database-and-local-fictional-accounts) to test two verified tutors, an unverified tutor, administrator, student and parent/guardian without changing real eligibility. Run `npm run db:migrate` on the explicitly intended database before starting the current application; no account or room is automatically verified or seeded.

## Deploy on Railway

For group chat, start with [release readiness](docs/chat-release-readiness.md), follow the [Railway staging procedure](docs/chat-railway-staging.md) and record [manual acceptance](docs/chat-user-acceptance-testing.md).

1. Add a PostgreSQL service that includes PostGIS. For a new database you can use the same `postgis/postgis:17-3.7` image as local development. Attach a Railway volume at `/var/lib/postgresql/data`. For a raw image, set `POSTGRES_DB`, `POSTGRES_USER` and a strong, unique `POSTGRES_PASSWORD` on the database service before first boot.
2. Connect the web service to this repository's `main` branch, using the repository root. Generate its public HTTPS domain or attach your custom domain.
3. Set the following variables on the **web service**.

| Variable | Railway value |
| --- | --- |
| `DATABASE_URL` | Reference the database service's private PostgreSQL URL. For example, use `${{PostGIS.DATABASE_URL}}` if the service is named `PostGIS` and exports that variable. For a raw image, construct a PostgreSQL URL using its user, URL-encoded password, Railway private hostname, port 5432 and database name. |
| `BETTER_AUTH_URL` | The exact public origin, such as `https://your-domain.example` |
| `BETTER_AUTH_SECRET` | A separate random secret for this environment. Keep it stable across releases. |
| `GOOGLE_CLIENT_ID` | Optional Google Web application OAuth client ID. Set together with the secret to enable Google authentication. |
| `GOOGLE_CLIENT_SECRET` | The matching OAuth client secret, stored only on the server. |
| `NEXT_PUBLIC_REALTIME_URL` | Realtime service's public HTTPS origin, available when building the web application. Contains no secrets. |

Generate the production auth secret locally, then paste the output into the Railway variable:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

4. Review the actual web **Pre-deploy Command** and automatic-deploy settings in Railway. For the current multi-service chat schema, use the [controlled deployment runbook](docs/chat-production-deployment.md) before migrations; an automatic `npm run db:migrate` while incompatible services remain active is unsafe. The approved migration principal needs schema privileges and PostGIS (or have the database administrator enable PostGIS first).
5. Deploy with `npm run build` and `npm start`. Register a test account through `/account` to verify the live connection. If Google is configured, register its production callback in Google Cloud as described above, then perform a real Google registration, sign-in and same-email connection check. Simulated provider tests do not verify Google Cloud configuration. Redeploy after changing the web service's environment variables.

Auth cookies and callback origins use the public website URL. Database traffic uses the private connection. Migrations under `db/migrations/` are applied transactionally, recorded once, and serialized across concurrent deploys. Add a new numbered SQL file for each future schema change.

Deploy the second service as `tutorseekers-realtime` from the same repository root, using build command `npm run realtime:build`, start command `npm run realtime:start`, readiness path `/ready` and one replica. Keep `/health` for process diagnostics. It has no migration command and does not require web auth secrets; configure `DATABASE_URL` for the same database with the [restricted authentication/messaging/privacy/receipt column grants](docs/realtime.md#database-permissions). The listener uses that URL by default; with transaction pooling, set private `REALTIME_LISTENER_DATABASE_URL` to a direct/session-preserving connection. Keep the exact allowed web HTTPS origin and existing production settings. Follow the [controlled multi-service deployment runbook](docs/chat-production-deployment.md): drain incompatible readers/writers/listeners, apply all pending repository migrations and reviewed grants, run schema and runtime preflights, then verify compatible realtime and web before restoring traffic. Migrations 019/020 add no realtime or notification grants and do not extend their readiness prerequisites. A separately restricted web writer also needs the documented receipt-table writes and invoker-function EXECUTE grants, plus the separately reviewed administrator/tutor statement grants described in the [chat architecture guide](docs/chat-rooms.md#audit-and-database-privileges). Keep the existing web authentication secret stable: it protects private recovery cursors and session-bound body proofs, and binds administrator/tutor forms to their current session. Verify reconnect and silent missed-message recovery, session invalidation, unread totals, direct block/closure permissions, draft revocation, presence opt-in/opt-out and no-retroactive read sharing. Keep additive migrations and data during a binary rollback. No Railway resource or setting is changed by this implementation; see the [receipt deployment guide](docs/realtime.md#message-receipt-invalidation) and the earlier [TS-RT-008](docs/ts-rt-008-handover.md) and [TS-RT-010](docs/ts-rt-010-handover.md) handovers.

The web-only `POST /api/realtime/ticket` validates the current session and browser origin, defaults to a 60-second ticket lifetime and limits issuance to 30 requests per session per minute. Only hashes are stored. The browser provider obtains a fresh ticket for every connection attempt, uses bounded retry delays and honors `Retry-After`. PostgreSQL triggers signal committed session deletion and account role/ban changes; realtime verifies current database state before invalidating affected connections. Periodic validation and reconciliation after listener recovery remain safeguards for missed signals. The two existing sign-out controls also suspend local connections immediately and notify other tabs without sharing credentials. Set the public realtime URL before the web build; changing it requires a rebuild.

TS-RT-005 adds a versioned PostgreSQL event contract, transactional server publisher, bounded dispatcher and reconnecting listener on `tutorseekers_realtime`. Migration 005 notifications remain transient signals. TS-RT-008 adds a content-free PostgreSQL recipient journal, session-bound private cursors and bounded missed-change reconciliation, including a60–90-second visible-online integrity check for silently lost notifications. Recovery preserves current authorization, draft generations and bounded inbox/history windows. Run `npm run messaging:test:recovery` against the documented isolated test database and `npm run messaging:benchmark:recovery` for the opt-in recovery workload. No extra service or message broker is required. See [the recovery handover](docs/ts-rt-008-handover.md), [database notifications](docs/realtime.md#postgresql-notifications), [the browser integration](docs/realtime.md#browser-provider-and-hooks) and [the benchmarks](docs/messaging-recovery-benchmark.md).

Follow the [complete Railway realtime instructions](docs/realtime.md#railway-deployment) for service settings, public HTTPS networking, watch paths and the supplied `railway.realtime.json`. Railway has [deprecated Config as Code for new services](https://docs.railway.com/infrastructure-as-code), so use the documented dashboard settings for a new service; the JSON manifest is a legacy/reference configuration.

## Group chat message search

Joined members can search their current room, filter by UTC dates or My messages
only, and open bounded historical context without losing their draft or marking
intervening messages read. See the [TS-CHAT-020 handover](docs/ts-chat-020-handover.md)
for full-text semantics, migration 036, narrow grants, performance qualification,
deployment and rollback.

## Group message replies

Joined members can select Reply from a message menu, keep or cancel their draft,
and navigate an authorised quoted original using the existing bounded historical
context. Creation is disabled by default (`CHAT_MESSAGE_REPLIES_ENABLED=false`);
stored replies remain readable. Apply migration 037 and reviewed web grants before
enabling. See [the reply handover](docs/ts-chat-021-handover.md) for security,
validation, performance, rollout and rollback.

## Group chat mentions

Use `@` at a word boundary to choose a recent author in the current room.
Only explicit selections notify. Room notifications now include **Mentions only**.
Creation defaults to off. Apply migration 038 and update restricted grants before
deploying these binaries. See the [rollout guide](docs/chat-production-deployment.md#room-mentions)
and [TS-CHAT-022 handover](docs/ts-chat-022-handover.md).
