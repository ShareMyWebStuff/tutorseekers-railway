# PostgreSQL runtime roles

TS-DEPLOY-001 covers the core website and realtime service on PostgreSQL 17 with PostGIS through migration 048. Use the reviewed release in an approved change window. Keep the runtimes drained until both service preflights and smoke checks succeed. Follow the [deployment procedure](chat-production-deployment.md) for backups, restore evidence and migration ordering.

## Prepare the temporary Railway service

1. After review and merge, deploy the same commit to `tutorseekers-migrations`. Use the repository root, Node 24 via mise and `npm ci --include=dev`. Keep `tsx`, TypeScript sources, `scripts/deployment-manifest.json` and `db/migrations` in the runtime image. Use a private, running container for SSH, for example with start command `sleep infinity` in a Linux image that supports it. Disable automatic migration or grant commands. No public domain is needed.
2. Give only this service the private administrative `DATABASE_URL` for `ts_owner` on `postgres.railway.internal` port 5432. Use a direct PostgreSQL URL with an explicit login and database path. Only an optional `sslmode=require` or `sslmode=verify-full` query parameter is supported. Keep it in Railway secrets. Never print the URL or paste credentials into a shell command.
3. Check the following settings privately. Existing environment values take precedence over a local `.env`. The utility never writes an environment file.

| Setting | Staging value | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Private owner URL | Required on the migration service |
| `DB_ROLES_EXPECTED_DATABASE` | `tutorseekers` | Default expected URL path and connected database |
| `DB_ROLES_SCHEMA` | `public` | Default application schema |
| `DB_ROLES_WEB_ROLE` | `web_service` | Default website login |
| `DB_ROLES_REALTIME_ROLE` | `realtime_service` | Default realtime login |
| `RAILWAY_ENVIRONMENT_NAME` | `staging` | Railway environment identity supplied by the platform |
| `NODE_ENV` | `production` | Supported on staging |

Use lower-case ASCII identifiers starting with a letter, followed by letters, numbers or underscores, at most 63 characters. System names and ambiguous role names are rejected. The two logins must be distinct and independent of the administrator.

## Connect from Windows Command Prompt

Check the linked project, branch, deployed commit and environment in Railway. Run [Railway status](https://docs.railway.com/cli/status) first. If the wrong project or environment is selected, stop. Use [Railway SSH](https://docs.railway.com/cli/ssh) for private networking and the deployed filesystem.

```bat
railway status
railway ssh --service tutorseekers-migrations --environment staging
```

Inside the container, check only the environment name and tooling. Non-interactive SSH shells may lack npm on PATH. The mise wrapper works around this.

```sh
printenv RAILWAY_ENVIRONMENT_NAME
mise exec -- node --version
mise exec -- npm --version
mise exec -- npm run deploy:preflight -- --phase=after-migration --service=database
mise exec -- npm run db:roles:plan
```

The database must already be migrated. If pending changes appear, follow the controlled migration procedure first. An elevated-principal warning for the migration owner is expected. Investigate mandatory failures before continuing.

## Missing logins

Check each named login. Where the plan reports a missing role, use a trusted interactive `psql` session connected privately to the same database as an authorised role administrator. If the migration image lacks `psql`, use the private database administration console or an approved client with private access. Check `SELECT current_database(), current_user;`. Create only the missing login, using the reviewed names. The following commands assume the defaults.

```sql
CREATE ROLE web_service LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE realtime_service LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
```

Generate a different long random password for each login in a password manager. Run the corresponding interactive psql command and enter it at the hidden prompts. Store each password privately in the password manager and its service secret. Avoid SQL password literals or command history.

```text
\password web_service
\password realtime_service
```

Leave existing passwords unchanged. Never grant owner membership. Repeat the plan after creating missing logins.

## Review and apply

The following is an illustrative **abbreviated** plan. Counts depend on the existing ACLs. Each required column and operation counts separately. Related columns are grouped into one grant per operation and object.

```text
TutorSeekers database permissions — plan
Database tutorseekers  Schema public  Connected role ts_owner
web_service  Existing 10  Missing 964  Prohibited 0
  Missing  SELECT TABLE user.email
realtime_service  Existing 3  Missing 128  Prohibited 0
  Missing  SELECT TABLE session.userId
```

Check the database, schema, administrator and both roles against the selected service. Inspect every missing operation. Missing grants alone can give a passing plan. Excess privileges, unsafe roles, missing dependencies or insufficient grant authority block apply. For JSON, use `mise exec -- npm run --silent db:roles:plan -- --json` or `mise exec -- npm run --silent db:roles:verify -- --json`. Exit code 1 means the requested check or operation failed.

After approving the plan, run each command separately inside the same migration service.

```sh
mise exec -- npm run db:roles:apply -- --confirm
mise exec -- npm run db:roles:verify
```

Expect zero missing and prohibited entries on verification. Reapplying should show `Grants committed 0`. If a connection drops during commit, verify before retrying. No automatic removal, role creation or password rotation occurs.

Writes require the exact private hostname and Railway environment `staging` or `production`. Production also needs `--confirm-production=tutorseekers` with the actual expected database name alongside `--confirm`. Use production only after separate approval. Off Railway, apply accepts only loopback with an explicit `DB_ROLES_EXPECTED_DATABASE`. Local production mode requires the additional confirmation too. Plan and verify are read-only.

## Configure and test both services

Set `DATABASE_URL` independently in each runtime's private variables. Select the same host, port, database and schema as above. Use `web_service` for `tutorseekers-web` and `realtime_service` for `tutorseekers-realtime`. The URL format is `postgresql://LOGIN:ENCODED_PASSWORD@postgres.railway.internal:5432/tutorseekers`. Replace the placeholders privately and URL-encode special characters in each password. If configured, the dedicated listener URL must use restricted realtime credentials and a session-preserving connection. Never share the owner URL. For private schemas configure each login's application search path separately and pass `--schema=...` to preflight.

Deploy the compatible runtime builds with their service-specific settings. From Windows, SSH to each service separately. Run the matching command inside it with its actual runtime environment and the same tooling available.

| Windows Command Prompt | Inside that service |
| --- | --- |
| `railway ssh --service tutorseekers-web --environment staging` | `mise exec -- npm run deploy:preflight -- --phase=after-migration --service=web` |
| `railway ssh --service tutorseekers-realtime --environment staging` | `mise exec -- npm run deploy:preflight -- --phase=after-migration --service=realtime` |

Check mandatory results, web `/api/health/ready`, realtime `/ready`, listener subscription, synthetic sign-in, ticket use, admission, message delivery and moderation before restoring traffic. Catalog verification cannot test passwords, network policy, environment configuration or application behaviour. CI separately exercises real restricted login connections on disposable infrastructure.

Record the release and sanitised results. Exit SSH. Confirm no pending change, pre-deploy task or service reference depends on the temporary service. Remove its private owner URL and delete only `tutorseekers-migrations` in the selected environment. Preserve the database, volume, runtime secrets and backups.

## What is verified

- The pinned migration digest, complete ordered ledger and existing deployment manifest guard 876 definitions. The utility additionally checks the reviewed relation and column names, sequence, signatures and triggers. Unexpected application relations, functions and columns fail closed. PostGIS extension members are outside the grant inventory.
- `shared/server/deployment-role-permissions.ts` defines Better Auth, Google account linking, sessions, verification, database rate limits, private messaging, relationships, recovery, receipts and existing outbox SQL. It shares `webChatRequirements` with preflight and room projections with realtime readiness. Grants cover installed features even when their switches are off.
- Website writes use explicit columns and required deletes. PostgreSQL row locks require UPDATE on at least one column. For locked identities, profiles, guardian links and blocks the inventory selects a timestamp for this purpose. This permits timestamp assignment subject to triggers. It confers no permission to edit the corresponding eligibility fields. Message bodies, audit and moderation history remain append-only. Web uses the moderation sequence and reviewed chat, messaging and cancellation functions.
- Realtime has decision and routing columns, ledger reads, ticket and rate cleanup, recovery journal deletion, retention-floor update and cleanup function execution. No message content, account secrets, direct chat writes or sequence usage is granted. Both services need CONNECT and schema USAGE.
- [PostgreSQL privilege functions](https://www.postgresql.org/docs/17/functions-info.html) check the named role OIDs, PUBLIC, inheritance and grant authority. Runtime ownership, elevated attributes, grant options and any role memberships block provisioning. This includes memberships without automatic inheritance. Broad table rights on column-restricted tables are flagged even when all current columns happen to be required. Default PUBLIC TEMP and CONNECT on the database, schema USAGE and the legacy PUBLIC EXECUTE defaults on manifest-checked invoker functions outside chat are compatible. The utility adds no PUBLIC rights. Review other schemas, extension ACLs, server defaults, login policies and role settings separately.
- Plan and verify use read-only transactions. Apply takes transaction advisory lock `816205422` shared with migrations, recomputes the inventory and checks effective grants again before commit. Avoid concurrent manual DDL and role changes. PostgreSQL 17 deadlines are 4 seconds for connection, 1.5 seconds for locks, 5 seconds per statement, 8 seconds idle in transaction and 30 seconds for the transaction. See [PostgreSQL privileges](https://www.postgresql.org/docs/17/ddl-priv.html) and [client defaults](https://www.postgresql.org/docs/17/runtime-config-client.html).

## Troubleshooting and future changes

| Symptom | Action |
| --- | --- |
| Missing login | Use the private creation procedure above. Check LOGIN and validity. |
| Wrong database or schema | Stop. Confirm the project, host, URL path and actual ledger with the owner. Correct the target settings only after independent confirmation. |
| Excess, ownership or membership | Have the DBA trace direct grants, PUBLIC and membership paths. Review dependencies before any manual revocation. Prefer dedicated clean logins. Run plan again. |
| Missing column, sequence or function | Check the deployed SHA, schema and runtime URL. Compare the exact object, operation and function signature with the reviewed inventory. Re-plan as the owner. A missing built-in notification privilege requires DBA review. |
| Owner cannot grant | Ask the object owner to review grant authority for that specific object. Keep both services restricted. |
| npm unavailable or missing `tsx` | Use `mise exec --` in the repository root. Rebuild with Node 24, locked development dependencies and deployment sources if needed. |
| Unexpected object, digest or missing migration | Stop and compare with the release. Review SQL, triggers, row locks, RETURNING and conflict paths. For new migrations update the typed inventory, reviewed digest, tests and reference catalog through the established isolated generation workflow. Never edit installed history or regenerate against staging to accept drift. |
| Advisory lock busy or timeout | Inspect the migration window and lock holders with the owner. Wait for the conflicting transaction to finish. Verify and plan again. |

Before enabling files, use a separate scanner/worker login for leases, scan outcomes and cleanup, and a [monitor login](chat-attachment-operations.md#private-configuration) for approved operational projections. Independent maintenance needs reviewed cleanup-only permissions. [Browser push](browser-push-notifications.md) requires separate processor access to encrypted subscription data and job delivery state. [Email](message-email-notifications.md) needs separate worker and webhook privileges for delivery, suppression, provider events and batches. Core intent enqueue and cancellation grants do not qualify delivery. Recording and other future services require their own reviewed roles and migrations.

For local qualification, point `CHAT_TEST_DATABASE_URL` only at a disposable loopback PostgreSQL 17/PostGIS cluster with database `tutorseekers_chat_test`. Run `npm run db:roles:test` as the disposable cluster administrator. It creates a random sibling database, migrates it, creates temporary logins, tests grant failure using a database event trigger and removes its fixtures. Never run these tests on a shared or deployed cluster.
