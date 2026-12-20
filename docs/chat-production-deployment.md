# Controlled chat deployment

This is an operator procedure, not a production approval. Local/CI preflight
success does not prove backup viability, running binary compatibility, listener
health, traffic draining, or Railway dashboard settings. No production deployment,
migration, grant, flag or Railway configuration is changed by this ticket.

## Preflight

Run from a trusted operator checkout after normal `npm ci` (including the existing
`tsx` developer tooling), using each service's **actual** connection and
environment, not the migration owner's credentials in place of a runtime role:

```sh
npm run deploy:preflight -- --phase=before-migration --service=database
npm run deploy:preflight -- --phase=after-migration --service=database
npm run deploy:preflight -- --phase=after-migration --service=realtime
npm run --silent deploy:preflight -- --phase=after-migration --service=web --json
```

Use npm's `--silent` switch for JSON consumers to suppress its command header.
The CLI writes one JSON report to stdout; keep stderr separate when capturing it.

The default phase is `after-migration`, service `web`, schema `public`. Explicit
`--schema=application_schema` supports established private schemas. Existing shell
variables override `.env`, just as for the migration runner. Review the intended
target privately; output intentionally omits URLs, roles and credentials. Runtime
preflight requires USAGE on that schema and SELECT on `app_migration` in addition
to its actual application grants. No permissions are granted automatically.

Before mode accepts an empty database or a valid prefix of repository migration
names; pending migrations are WARNING, not corruption. Gaps, duplicates and unknown
versions fail. After mode requires every migration discovered in `db/migrations`,
then compares the migration-derived reference catalog with actual tables, columns,
constraints/FKs, indexes, function bodies/settings and trigger bindings, operations
and enablement. This includes 028's limits, 029's targeted membership publisher,
030's admission-scoped preference guards, 031's removal/audit controls, 032's
append-only receipts and 033's posting guards/notification/index. Ordinary-origin
and ALWAYS triggers are accepted; disabled/replica-only enforcement fails.

Web checks current chat reads/writes, serialization-column UPDATE, mutable mute
columns, functions, sequences and excessive append-only privileges. Realtime reuses
the existing readiness SQL for foundation/decision-column grants and checks known
private-column and chat-write denials, including column-only excess grants.
Production superuser/BYPASSRLS, role/database creation or replication connections
fail runtime checks; development owners produce WARNING and are not least-privilege
qualification. `--service=database` scopes automated results to schema/history;
runtime permissions on other connections remain explicitly UNVERIFIED. Non-chat
business/auth grants and complete arbitrary-role least-privilege proof remain
operator responsibilities, not inferred from this targeted matrix.

All database work uses a startup read-only default and explicit read-only transaction,
3-second connection, 5-second statement, 6-second client-query and 1-second lock
bounds. Errors are sanitised; connections close on success/failure. There are no
repairs, notifications, migration applications, grants or retries. The existing ledger
has no checksums: historical SQL integrity is UNVERIFIED rather than retroactively
enforced. The reference source digest checks repository/reference freshness only.
Source text and function bodies normalize CRLF to LF for Windows/Linux checkouts.

Exit codes: **0** all mandatory applicable automated checks pass; **1** mandatory
failure or unverified prerequisite/database execution failure; **2** invalid arguments
or unrecoverable command setup failure. Optional warnings/unverified cross-service
checks and MANUAL CHECK do not turn 0 into a production admission decision. JSON
contains stable IDs, status, mandatory flag, descriptions, phase/service, result and
exitCode. Human output suppresses repetitive successful object rows; JSON retains them.

After a migration source change, a developer regenerates the reference using
`npm run deploy:manifest` with the existing guarded **loopback disposable**
`CHAT_TEST_DATABASE_URL`. This separate developer command creates/deletes its own
nonce schema; `deploy:preflight` never does. Review the generated metadata diff.
CI compares a fresh migration fixture to the committed reference so additions do
not require rewriting the verifier or silently keeping an obsolete version ceiling.

## Prepare and drain (manual)

Confirm the intended commit and its CI results. Inventory actual deployed web and
realtime commits, principals, flags, migration ledger, direct listener connection,
backup snapshot/retention and tested restoration arrangements. Confirm the Railway
automatic-deploy and web Pre-deploy Command settings in the dashboard. The repository
only defines the realtime manifest; it cannot prove the web dashboard configuration.

Run before-migration preflight. Review failures, expected pending migrations and
legacy migration names explicitly; never delete ledger rows to obtain PASS.
Pause unintended automatic deployments using the authorised operational procedure.
Keep moderation/posting write controls off while preparing the maintenance window.
These flags do not erase existing removals/mutes or stop ordinary membership routes.

Drain **all incompatible web readers, writers and realtime consumers**, and verify
no old instance processes traffic before migrations. Old web readers can expose
removed originals; old strict listeners ignore new 029/033 events; latest realtime
requires current chat/posting schema. The transactional/advisory-locked migration
runner serializes migrations, not application versions. Railway's realtime manifest
has one replica, `/ready`, and ten-second draining; this is not proof of a completed
cross-service drain. An automatic web migration while older services serve traffic
is not an approved substitute for this controlled window.

## Migrate and restore compatible traffic

1. With old traffic drained, run `npm run db:migrate` using the approved migration
   principal and target. Apply every pending file, without editing historical SQL.
2. Apply reviewed runtime grants through the authorised grant procedure. Use the
   [member-management grant matrix](chat-room-member-management.md#database-dependencies-and-minimum-grants)
   and [realtime permissions](realtime.md#database-permissions); include the manager
   room-sequence UPDATE fence and four safe realtime mute-decision columns.
3. Run after-migration schema preflight, then separate runtime-principal checks.
   Investigate FAIL/mandatory UNVERIFIED before serving traffic. A migration-owner
   PASS never replaces runtime-role evidence.
4. Start only compatible realtime binaries. Verify `/ready`, PostgreSQL listener
   subscription/reconnection and the intended single-replica topology using existing
   restricted diagnostics. The CLI does not observe a running process's LISTEN state.
5. Deploy compatible web readers/writers with the intended build-time
   `NEXT_PUBLIC_REALTIME_URL`. Keep authentication secrets stable. Verify sign-in,
   `/api/health/ready` and actual directory/history requests: web readiness is a
   coalesced connectivity check, not a full schema/grant certificate.
6. Perform controlled smoke checks, enable the approved moderation/posting features
   in the reviewed environment, repeat affected checks, and deliberately restore
   traffic. Operators—not the preflight—perform every flag/deployment action.

## Functional smoke checks

Use isolated fictional accounts for automation. Production smoke operations require
separate explicit operator approval and controlled accounts/data. Check sign-in;
room discovery; standard/tutor rooms; group delivery and notifications; read/unread
counts; message removal and removed-history replay; member removal, restriction,
ban and reinstatement; temporary mute, expiry, indefinite mute and revocation;
immediate realtime permission withdrawal; reconnect/session recovery; administrator
moderation access. Check independent reading/incoming delivery and preservation of
drafts throughout permission changes. Use existing feature browser/integration suites
for staging; do not substitute only a health endpoint.

## Failure and rollback

On preflight, grant or readiness failure, keep incompatible services drained and
traffic restricted. Correct via reviewed forward deployment/grants; re-run the
same phase and service scope. A migration failure rolls back its transaction under
the existing runner; investigate before retrying—do not reset or alter history.

On web failure, unexpected authorization, removed-message visibility or notification
regression, contain traffic/affected processing and preserve audit and evidence.
Disabling new controls does not undo old removals/mutes. Only roll back to binaries
that retain current visibility and posting enforcement and understand stored events.
Blind old-binary rollback or reversing additive migrations can reintroduce disclosure.
Prefer a compatible forward fix or controlled shutdown. Database restoration is an
approved incident procedure with reconciled writes/evidence, never an automatic
preflight action. Production state remains unverified by local/CI evidence.
