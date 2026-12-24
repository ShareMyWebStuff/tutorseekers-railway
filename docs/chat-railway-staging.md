# Railway staging for group chat

**TS-CHAT-032 · PENDING STAGING**. This is an operator plan for a separately authorised staging window. It makes no changes to Railway. Start with [release readiness](chat-release-readiness.md). Use only synthetic data and a fresh staging environment. Confirm service availability, region, storage persistence, budget, backups and access to private logs before provisioning.

## Service layout

Connect the approved revision of `ShareMyWebStuff/tutorseekers-railway` to each application service. Use repository root `/` for all of them, including realtime. Pin or verify the same reviewed Git SHA across deployments. Check the selected environment and disable unintended automatic deploys, copied production references and automatic migration hooks before the first build. No secrets belong in Git.

| Service | Build or provisioning | Start or operation | Route and probe |
| --- | --- | --- | --- |
| PostgreSQL with PostGIS | Private persistent database. CI uses `postgis/postgis:17-3.7` | Confirm extension support, data volume and restore before migration | Private DB access only |
| Web | Node 24.x, `npm ci` including build tools, `npm run build` | `npm start` | Public staging HTTPS, readiness `/api/health/ready` and liveness `/api/health/live` |
| Realtime | Node 24.x, same locked install, `npm run realtime:build` | `npm run realtime:start`, one instance | Separate public HTTPS, readiness `/ready` and liveness `/health` |
| Migration and operator tasks | Trusted root checkout with Node 24, `npm ci` including `tsx`, private DB reachability | One-off commands below with the intended role | No public route |
| Attachment worker, if enabled | Same root and Node 24, retain `tsx`, Sharp and native libraries at runtime. No Next build needed | `npm run chat:attachments:worker`, one supervised instance | Private process. Use CLI health and separate status |
| Scanner and storage, if enabled | Vetted private ClamAV with signature refresh, two dedicated private R2 buckets | Start scanner before worker. Verify bucket policies | Worker-only scanner TCP, private object API credentials. No public bucket or scanner route |

Verify the actual install step includes dev dependencies for compilation and all operator tools. Avoid pruning `tsx` from worker images. Select [railway.realtime.json](../railway.realtime.json) as the config file **only for realtime**. Confirm effective Railpack build, one replica, 30-second readiness timeout, ten-second drain and restart policy. [Railway config precedence](https://docs.railway.com/config-as-code/reference) can override dashboard values. Web and worker settings require separate inspection.

Confirm the [private network](https://docs.railway.com/networking/private-networking) resolves each private hostname from the consuming runtime. Use private DB connectivity and private scanner TCP, never a public TCP proxy. Allow restricted outbound HTTPS for object storage. Verify service targets, TLS certificates and `PORT` mapping for both [public origins](https://docs.railway.com/networking/public-networking). Test actual Socket.IO polling and WSS upgrade on `/socket.io/` through the proxy. Preserve Origin and upgrade headers. The web domain is the browser origin. Check idle timeouts and reconnects.

Check [Railway healthchecks](https://docs.railway.com/deployments/healthchecks), restarts, sleep settings and the plan's limits. Keep persistent realtime and worker processes awake. Continuous checks can affect restart behaviour. Confirm real probe history and use independent ongoing alerts. Do not infer delivery or scanner health from web readiness.

## Configuration inventory

The tables describe the proposed isolated configuration. Substitute private values in Railway. Never paste resolved variables into reports. Names sharing a cell are separate variables, with examples in the same order. **Required** means needed for this setup, **conditional** applies only to the stated feature, **optional** allows the repository default. Sensitive includes private endpoints and identifiers. W is web, R realtime, F file worker, M independent file monitor and D database. See [runtime auth](../src/lib/auth.ts), [auth options](../src/lib/auth-options.ts), [ticket validation](../shared/server/realtime-auth-config.ts), [realtime settings](../realtime/src/config.ts) and [environment template](../.env.example).

| Variable | Service | Need | Safe example | Sensitive | Purpose and dependency |
| --- | --- | --- | --- | --- | --- |
| `NODE_ENV` | W, R | Required runtime | `production` | No | Production behaviour on staging. Keep build tools available |
| `PORT` | W, R | Required | Railway assigned | No | Each process listens on its own routed port |
| `REALTIME_PORT` | R | Optional | `3001` | No | Fallback only when `PORT` is absent |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | D | Conditional | `<stage-db>`, `<bootstrap-role>`, `<generated-password>` | Yes | Raw image initialisation only. Persist PG17 data at `/var/lib/postgresql/data`. Keep bootstrap credentials off runtime services |
| `DATABASE_URL` | W, R, operator | Required | `<private-url-for-this-role>` | Yes | Same database, separate restricted logins. Use migration owner only during database steps and maintenance role only for cleanup |
| `BETTER_AUTH_URL` | W | Required | `https://stage.example.com` | No | Exact public web origin for auth, trusted ticket requests and callbacks |
| `BETTER_AUTH_SECRET` | W | Required | `<stable-random-stage-secret>` | Yes | Generate independently with at least 32 characters. Keep stable across web instances |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | W | Conditional | `<stage-client>`, `<oauth-secret>` | Yes | Supply together for [Google sign-in](../README.md#google-authentication). Authorise web origin and exact `/api/auth/callback/google` URI |
| `NEXT_PUBLIC_REALTIME_URL` | W | Required | `https://live-stage.example.com` | No | Public realtime origin during build and preflight. Rebuild web on change |
| `REALTIME_ALLOWED_ORIGINS` | R | Required | `https://stage.example.com` | No | Comma-separated exact web origins, no wildcard, path or credentials |
| `REALTIME_LISTENER_DATABASE_URL` | R | Conditional | `<private-direct-listener-url>` | Yes | Defaults to R's DB connection. Supply a direct or session-preserving connection to the same DB when using transaction pooling |
| `REALTIME_TICKET_TTL_SECONDS`, `REALTIME_TICKET_RATE_LIMIT_PER_MINUTE` | W | Optional | `60`, `30` | No | Single-use ticket lifetime and issue budget. Honour 429 deadlines |
| `REALTIME_SESSION_CHECK_INTERVAL_SECONDS`, `REALTIME_AUTH_TIMEOUT_MS` | R | Optional | `60`, `5000` | No | Recheck sessions and bound authentication work |
| `REALTIME_DB_POOL_MAX` | R | Optional | `5` | No | Auth pool. Budget web's fixed 10, listener, F pool of 2, monitors, maintenance, optional workers and overlap separately |
| `REALTIME_LISTENER_CONNECT_TIMEOUT_MS`, `REALTIME_LISTENER_RETRY_MAX_MS` | R | Optional | `5000`, `30000` | No | Connection deadline and reconnect cap |
| `REALTIME_EVENT_CONCURRENCY`, `REALTIME_EVENT_QUEUE_MAX` | R | Optional | `4`, `1000` | No | Bounded dispatch. Investigate saturation before tuning |
| `REALTIME_LOG_LEVEL` | R | Optional | `info` | No | Include private aggregate snapshots |
| `OPERATIONAL_METRICS_ENABLED` | W, R separately | Optional | `true` during checks | No | Web aggregates and opt-in room counts on R. Restore previous settings after diagnosis |
| `WEB_PUSH_ENABLED`, `EMAIL_NOTIFICATIONS_ENABLED` | W, R | Optional | `false`, `false` | No | Keep external delivery off. Separate [push](browser-push-notifications.md) and [email](message-email-notifications.md) approvals and credentials required before enabling |

Use Better Auth's existing session and cookie policy. The application uses database-backed rate limiting and the library's session defaults. Check the approved expiry policy against the installed version before admitting testers. Verify actual session lifetime, logout, account change and expiry, host scope, Secure and HttpOnly attributes over HTTPS. Do not move the web auth secret to R. Email/password sign-in remains available without Google. Public registration creates a tutor account and conveys no verified status.

## Feature settings

Start optional writes disabled. Use literal lower-case booleans and decimal integers. Record the selected values privately and enable only reviewed cohorts after compatible readers, grants and operators are ready. Check [feature-specific rollout and rollback](chat-production-deployment.md) before each change.

| Variable | Service | Need | Safe example | Sensitive | Purpose and dependency |
| --- | --- | --- | --- | --- | --- |
| `CHAT_ROOM_MODERATION_ENABLED`, `CHAT_ROOM_POSTING_MUTES_ENABLED` | W | Optional | `false`, `false` | No | Enable approved [moderation](chat-room-moderation.md) and [posting actions](chat-room-member-management.md) for their tests. Existing restrictions remain enforced |
| `CHAT_REPORT_ORDINARY_TEN_MINUTE_LIMIT`, `CHAT_REPORT_ORDINARY_HOURLY_LIMIT` | W | Optional | `5`, `20` | No | Ordinary report budgets |
| `CHAT_REPORT_SAFEGUARDING_TEN_MINUTE_LIMIT`, `CHAT_REPORT_SAFEGUARDING_HOURLY_LIMIT` | W | Optional | `10`, `40` | No | Independent safeguarding intake |
| `SAFEGUARDING_REMINDERS_ENABLED` | W | Optional | `false` | No | Case-age reminders require the three thresholds below |
| `SAFEGUARDING_URGENT_UNASSIGNED_MINUTES`, `SAFEGUARDING_HIGH_UNASSIGNED_MINUTES`, `SAFEGUARDING_OUTSTANDING_MINUTES` | W | Conditional | `15`, `60`, `1440` | No | Explicit reminder ages |
| `CHAT_CONTENT_CONTROLS_ENABLED`, `CHAT_SPAM_CONTROLS_ENABLED` | W | Optional | `false`, `false` | No | Independent [content and spam policy](ts-chat-019-handover.md) |
| `CHAT_SPAM_FINGERPRINT_KEY` | W | Conditional | `<64-random-hex-characters>` | Yes | Spam fingerprinting, same private key on supported writers |
| `CHAT_SPAM_BURST_LIMIT`, `CHAT_SPAM_BURST_WINDOW_SECONDS`, `CHAT_SPAM_DUPLICATE_LIMIT`, `CHAT_SPAM_DUPLICATE_WINDOW_SECONDS` | W | Optional | `8`, `10`, `3`, `60` | No | Spam policy thresholds and windows |
| `CHAT_CONTENT_MAX_LINKS`, `CHAT_CONTENT_CONTACT_POLICY` | W | Optional | `3`, `disabled` | No | Link and contact policy when content controls enabled |
| `CHAT_CONTENT_PROHIBITED_PHRASES_JSON` | W | Optional | `[]` | Yes | Private phrase policy array |
| `CHAT_SEARCH_REQUEST_LIMIT`, `CHAT_SEARCH_STATEMENT_TIMEOUT_MS` | W | Optional | `20`, `2000` | No | Current-room search budget and SQL bound |
| `CHAT_MESSAGE_REPLIES_ENABLED`, `CHAT_MESSAGE_MENTIONS_ENABLED` | W | Optional | `false`, `false` | No | Enable creation after compatible readers |
| `CHAT_MESSAGE_MAX_MENTIONS`, `CHAT_MENTION_SUGGESTION_LIMIT`, `CHAT_MENTION_SEARCH_REQUEST_LIMIT`, `CHAT_MENTION_RECIPIENT_LIMIT` | W | Optional | `10`, `10`, `60`, `30` | No | Mention limits, suggestion and recipient budgets |
| `CHAT_ROOM_PINS_ENABLED`, `CHAT_ROOM_MAX_PINNED_MESSAGES` | W | Optional | `false`, `5` | No | Pin controls and cap |
| `CHAT_MESSAGE_REACTIONS_ENABLED`, `CHAT_MESSAGE_BOOKMARKS_ENABLED` | R then W | Optional | `false`, `false` | No | Enable each on R before W. Disable W first |
| `CHAT_MESSAGE_MAX_REACTIONS_PER_USER`, `CHAT_MESSAGE_REACTION_LIMIT_PER_MINUTE` | W | Conditional | `3`, `60` | No | Supply for reactions |
| `CHAT_MESSAGE_BOOKMARK_LIMIT`, `CHAT_MESSAGE_BOOKMARK_LIMIT_PER_MINUTE` | W | Conditional | `1000`, `60` | No | Private saved-message bounds |
| `CHAT_MESSAGE_EDITING_ENABLED` | W | Optional | `false` | No | Requires compatible revision readers and cleanup |
| `CHAT_MESSAGE_EDIT_WINDOW_MINUTES`, `CHAT_MESSAGE_EDIT_MAX_REVISIONS`, `CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE` | W | Conditional | `15`, `5`, `20` | No | Supply all three for editing |

## Attachment settings

Keep both switches explicitly false through initial setup. F and M require a private environment. The status CLI does not load a local env file. Verify the [file settings](../src/lib/chat-rooms/attachments/config.ts), [monitor thresholds](chat-attachment-operations.md#private-configuration) and [R2 procedure](ts-chat-027-handover.md#railway-and-cloudflare-rollout).

| Variable | Service | Need | Safe example | Sensitive | Purpose and dependency |
| --- | --- | --- | --- | --- | --- |
| `CHAT_ATTACHMENTS_ENABLED`, `CHAT_ATTACHMENT_DELIVERY_ENABLED` | W, F, M | Conditional | `false`, `false` | No | Upload and delivery. Mirror effective settings for monitoring. Upload requires delivery |
| `CHAT_ATTACHMENT_WORKER_DATABASE_URL` | F | Required for worker | `<worker-private-url>` | Yes | Restricted claim and cleanup role |
| `CHAT_ATTACHMENT_MONITOR_DATABASE_URL` | F, M | Required for separate monitor role | `<monitor-private-url>` | Yes | Aggregate read only. Avoid the worker URL fallback |
| `CHAT_STORAGE_PROVIDER`, `CHAT_STORAGE_REGION`, `CHAT_STORAGE_FORCE_PATH_STYLE` | W, F, M | Conditional | `s3`, `auto`, `true` | No | R2 S3 API settings. Set path style explicitly |
| `CHAT_STORAGE_ENDPOINT` | W, F, M | Conditional | `https://storage.example.com` | Yes | Replace with account HTTPS origin without bucket path |
| `CHAT_STORAGE_QUARANTINE_BUCKET`, `CHAT_STORAGE_PUBLISHED_BUCKET` | W, F, M | Conditional | `stage-quarantine`, `stage-published` | Yes | Different private buckets with public access and browser CORS disabled |
| `CHAT_STORAGE_ACCESS_KEY_ID`, `CHAT_STORAGE_SECRET_ACCESS_KEY` | W, F, M | Conditional | `<service-key-id>`, `<service-secret>` | Yes | Separate least-privilege credentials for writes, processing and monitoring |
| `CHAT_ATTACHMENT_SCANNER_HOST`, `CHAT_ATTACHMENT_SCANNER_PORT` | F, M | Conditional | `clamav.railway.internal`, `3310` | Yes | Actual private scanner DNS and port for scans and probes |
| `CHAT_ATTACHMENT_SCAN_TIMEOUT_SECONDS` | F, M | Optional | `60` | No | Maximum scanner deadline |
| `CHAT_ATTACHMENT_MAX_BYTES`, `CHAT_ATTACHMENT_MAX_FILES`, `CHAT_ATTACHMENT_MAX_TOTAL_BYTES` | W, F | Optional | `10485760`, `3`, `26214400` | No | Per-file and per-message limits |
| `CHAT_ATTACHMENT_DAILY_BYTES`, `CHAT_ATTACHMENT_UPLOADS_PER_MINUTE`, `CHAT_ATTACHMENT_PENDING_TTL_MINUTES` | W | Optional | `104857600`, `10`, `30` | No | Reservation quota, request rate and pending lifetime |

Use the existing optional monitoring defaults. Do not set `CHAT_ATTACHMENT_INTEGRATION` in staging. Deny anonymous object access. Verify conditional writes, scoped reads, cleanup and bucket HEAD against the actual provider. Test proxy binary PUT size, timeouts, abort handling and no caching of protected downloads. Isolate unencrypted clamd TCP to approved private peers and maintain fresh signatures. Confirm worker memory limits, writable private scratch space and scanner headroom during updates. Do not apply blanket storage expiry.

## Controlled startup and verification

1. Confirm the selected SHA and CI. Record role grants, flag values, prior compatible releases and restore evidence for PostgreSQL and both buckets. Confirm available PostGIS with `SELECT name, default_version, installed_version FROM pg_available_extensions WHERE name = 'postgis'`. A missing row requires provisioning a capable database. A DBA may need to install the extension first. Check migration window and locks with the database owner.
2. In a trusted private checkout review the exact target of each command. Existing shell values take precedence over `.env`. Never use an inherited development URL. Run the first command below with the migration role. Review expected pending files, any ledger gaps, timestamp inversions and all mandatory failures. Stop on an unexpected result. Follow [prepare and drain](chat-production-deployment.md#prepare-and-drain-manual) for any existing deployment, including old readers, writers, listeners and cleanup workers. Verify termination before the second command.
3. Run the migration once. The [runner](../scripts/migrate.mjs) takes a transaction advisory lock and records pending SQL files in sorted order through 048. A fresh schema takes the entire sequence. On upgrades review the [046–048 compatibility steps](chat-production-deployment.md#group-file-release-ts-chat-027) before running, particularly the listener/client transition from 046 and worker drain before 048. Keep incompatible traffic offline. Never reset or edit the ledger.
4. After the database after-migration check, follow [Windows and Railway role provisioning](database-role-provisioning.md) to plan, review, apply and verify the core web and realtime grants. Separately provision the attachment worker and [monitor permissions](chat-attachment-operations.md#private-configuration) only when enabling those services. Use separate connections for the last three checks below. Each runtime needs its own environment, schema usage and migration ledger read. Run the commands individually at the indicated stage.

```sh
# Migration role, before the change
npm run deploy:preflight -- --phase=before-migration --service=database
# Migration role, only after review and drain
npm run db:migrate
# After grants, first as migration role
npm run deploy:preflight -- --phase=after-migration --service=database
# Switch to realtime environment and restricted login
npm run deploy:preflight -- --phase=after-migration --service=realtime
# Switch to web environment and restricted login
npm run deploy:preflight -- --phase=after-migration --service=web
```

Preflight is read-only. Resolve nonzero exits and mandatory UNVERIFIED or FAIL before continuing. Review optional and manual checks even on exit 0. Confirm installed PostGIS and the expected ledger. `npm run deploy:manifest` regenerates a development reference on guarded disposable loopback infrastructure after SQL changes. It is never a staging step.

5. If using files, check storage and scanner, then `npm run chat:attachments:worker -- health`. Expect `Storage and scanner healthy`. Start the supervised worker and run `npm run --silent chat:attachments:status` independently. Expect disabled when idle and switched off, healthy after activation. Investigate degraded (2), unhealthy or unknown (1). Watch progress and retry exhaustion, including during rollback. Monitor health alone cannot verify write privileges.
6. Start compatible R first. Confirm `/health` and `/ready` return 200, one subscribed listener and recovery after a controlled restart. Then deploy W and verify both web probes, sign-in, current membership, a room read, ticket issuance, secure transport, subscription and a real two-account delivery. Verify logout and negative access in a second tab. Recheck readiness after reconnect. Use the [checklist](chat-release-readiness.md) and [manual tests](chat-user-acceptance-testing.md).
7. Refresh older clients and enable approved features incrementally. Verify moderation and safeguarding before inviting the controlled group. For files enable delivery first, then uploads with the worker ready. Run a safe canary and verify authorised retrieval and denial. Check worker cleanup and schedule `npm run chat:content:cleanup` with the separate maintenance role for expired spam metadata. Record results and stop on access anomalies.

## Failure and rollback

Restrict traffic and preserve evidence. Pause uploads first, retaining compatible delivery where safe. Disable new feature writes on web and refresh clients before disabling corresponding realtime features. Keep processing and cleanup under review. Check [scanner and storage recovery](chat-attachment-operations.md#recovery-procedures) and [service recovery](realtime/runbook.md). Drain incompatible processes. Confirm the target environment can redeploy the recorded SHA and matching configuration.

A failed migration transaction rolls back. Committed migrations have no automatic down path. Retain grants, triggers, removals, mutes, revisions and file withdrawals. Old readers can expose superseded content. Redeploy only compatible binaries, otherwise stay restricted and repair forward. Restore data only under an approved incident plan reconciling writes, audit records and both buckets. Repeat role preflights, probes, recovery and denial tests before resuming. See [controlled rollback](chat-production-deployment.md#failure-and-rollback).
