# Controlled chat deployment

This is an operator procedure, not a production approval. Local/CI preflight
success does not prove backup viability, running binary compatibility, listener
health, traffic draining, or Railway dashboard settings. No production deployment,
migration, grant, flag or Railway configuration is changed by this ticket.

## Preflight

For the core web and realtime services, use the [role provisioning runbook](database-role-provisioning.md) after the database after-migration check and before the runtime checks. It consolidates the incremental permissions described below through migration 048. The utility never creates roles or removes rights. Keep optional processors and monitors separate.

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
append-only receipts, 033's posting guards/notification/index, 034's acceptance
metadata, 035's immutable metadata guard and 036's search index/budget. Ordinary-origin
and ALWAYS triggers are accepted; disabled/replica-only enforcement fails.

`migrations.history` checks membership/gaps independently of `migrations.order`.
The latter compares the ledger's `applied_at` against canonical filename order,
using exact PostgreSQL epoch microseconds rather than JavaScript Date precision
or database row order. A demonstrable inversion is a mandatory FAIL in either
phase. Missing, nullable, non-timestamptz or non-finite timestamp metadata also
fails. An empty database remains valid before migration; pending files fail after.
The unchanged migration runner uses a transaction, so `now()` may give many rows
identical timestamps. Ties do not fail: `migrations.order-evidence` explicitly
reports optional UNVERIFIED for order within those groups. Neither alphabetical
sorting nor physical tuples establish that missing historical evidence. Review
deployment records on failure; do not rewrite timestamps/names to obtain PASS.

Web checks current chat reads/writes, serialization-column UPDATE, mutable mute
columns, functions, sequences and excessive append-only privileges. Realtime reuses
the existing readiness SQL for foundation/decision-column grants and checks known
private-column and chat-write denials, including column-only excess grants.
Production superuser/BYPASSRLS, role/database creation or replication connections
fail runtime checks; development owners produce WARNING and are not least-privilege
qualification. `--service=database` scopes automated results to schema/history;
runtime permissions on other connections remain explicitly UNVERIFIED. The separate `db:roles:verify` command covers the reviewed authentication, account and private messaging permissions. Confirm actual service operations with restricted logins.

The typed inventory in `shared/server/deployment-permissions.ts` checks effective
table/column privileges, including inheritance, PUBLIC and ownership. Required
web INSERT/UPDATE targets accept column-only grants; SELECT requirements include
query predicates, conflict arbiters, EXCLUDED expressions and RETURNING projections.
Room/member locks use existing mutable-column access. All current chat functions
are invokers; their SQL side effects need the runtime's own privileges. Assigning
trigger NEW fields does not independently require UPDATE on those fields.

| Web operation group | Required writes |
| --- | --- |
| Room configuration/lifecycle and message sequence | Room INSERT and specific configuration/sequence UPDATE columns |
| Membership, restrictions and read state | Member INSERT/UPDATE; restriction INSERT/UPDATE, including invoker synchronization |
| Admin/member/tutor/workflow/message/search rate limits | INSERT keys/counters/windows and UPDATE counters/windows |
| Admin/tutor creation idempotency | Creation-request INSERT; no UPDATE/DELETE required |
| Invitations and membership requests | INSERT and decision/status/admission UPDATE columns |
| Messages and reports | Message INSERT; report INSERT and active UPDATE |
| Moderation cases, actions and removal state | Case INSERT/UPDATE, append-only action INSERT, removal-state INSERT/UPDATE |
| Posting mutes and operation receipts | Mute INSERT/mutable UPDATE and append-only receipt INSERT |
| Notification preferences | INSERT/mutable UPDATE; room preference DELETE for migration 030's invoker admission/identity cleanup |

Message/moderation rate limits do not acquire unnecessary DELETE requirements:
the current web repositories perform upserts, not cleanup deletes, on those tables.
Missing operations fail stable `permissions.web-write.<table>` checks and identify
the operation/column. `permissions.web-read`, `permissions.management` and
`permissions.posting-update` remain available; function/sequence and append-only
checks remain separate. This matrix covers chat requirements, not every auth grant.

`permissions.realtime-private` checks protected moderation action text/reasons,
report information, case investigation/provenance, private receipts/notes, audit
history, restriction actor history, posting reasons, stored bodies/client metadata,
private read activity, workflow payloads, account credentials and session/private
account information. Whole-table denials apply to evidence/credential/workflow
tables with no realtime read path; reviewed column denials preserve actual routing,
case-conflict and visibility decisions. For example, case protected/authorAuthority,
report case/reporter IDs, action case/actor/kind and removal revision/decision bits
remain usable. Existing direct chat write prohibitions remain enforced. Reports
identify only inventory objects/categories, never their stored values. Production
excess is mandatory FAIL; diagnostic local owners receive WARNING and explicitly
cannot establish least-privilege production readiness. Remediation is an approved
review of effective grants/role membership/ownership, never automatic GRANT/REVOKE.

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

## Content metadata grants and retention (TS-CHAT-019A)

Apply additive migrations 034 and 035 before deploying corrected writers. The
manifest is generated from both migrations; never hand-edit its fingerprints.
Use reviewed identifiers for the application schema and roles in the following
operator template (these are placeholders, not auto-executed grants):

```sql
GRANT SELECT, INSERT, DELETE ON application_schema.chat_room_content_acceptance TO web_writer;
GRANT UPDATE("messageId") ON application_schema.chat_room_content_acceptance TO web_writer;
GRANT SELECT("messageId", "expiresAt"), DELETE, UPDATE("messageId")
  ON application_schema.chat_room_content_acceptance TO content_maintenance;
```

Retain schema USAGE and existing canonical web grants. No table-wide UPDATE,
ownership, superuser or SECURITY DEFINER grant is required. Row locking requires
column UPDATE; migration 035 rejects actual updates, even no-op primary-key
updates. Neither role needs an explicit EXECUTE grant for the trigger function:
PostgreSQL checks trigger-function EXECUTE at trigger creation. Do not give
realtime, push, email or other readers access to this table. Web preflight checks
the narrow locking privilege and rejects realtime metadata disclosure.

With the maintenance principal's existing private DATABASE_URL, run
`npm run chat:content:cleanup`; repeat until the count is zero when draining.
Each operation fixes database `statement_timestamp()` once, selects at most 1,000
indexed expiry candidates and locks them with SKIP LOCKED. Inline cleanup uses 32.
Locked head candidates can reduce progress until their transaction releases;
cleanup never searches arbitrarily far past them or deletes unexpired metadata.
No service, timer or global lock is added. Physical retention still depends on
traffic or the established operational maintenance schedule.

Rollback flags on every writer first and retain migrations 034/035 and metadata.
Keep the narrow locking grant while any cleanup-capable old/new writer runs.
Never disable the immutable guard to restore broad metadata mutation. Re-run
preflight with each actual runtime role after migrations and grants.

## Current-room search rollout (TS-CHAT-020)

Migration 036 adds the native GIN message-search index and a separate account
search-budget table. Its transactional index build blocks message writes during
construction: plan a controlled write-maintenance window, apply it with the
migration owner, apply the narrow web-writer grants and run deployment preflight
using each actual runtime principal before rolling out the web build. Realtime
and notification readers receive no search-budget or message-body grant. Keep
proxy/body and PostgreSQL bind-parameter logging disabled for search privacy.
Rollback the web build while retaining the additive database objects and message
history. See [search handover](ts-chat-020-handover.md) for exact grants, limits,
qualified plans and index-build considerations.

## Reply rollout and rollback (TS-CHAT-021)

Apply additive migration `037_chat_room_message_replies.sql` with the existing
migration owner, retaining migrations 001-036 and all messages. The nullable
relationship requires a short DDL lock; drain writes and plan normal maintenance.
No index build, new service, WebSocket connection or worker is introduced.

Retain all reviewed canonical web grants and add the column privileges below
using actual reviewed schema and role identifiers (placeholders shown):

```sql
GRANT SELECT("replyToMessageId"), INSERT("replyToMessageId")
  ON application_schema.chat_room_message TO web_writer;
```

Do not grant UPDATE/DELETE or trigger-function EXECUTE for application sends.
Invoker trigger creation checks EXECUTE at migration time. Realtime, push and
email readers need no new grant and must not receive the relationship column.
The generated manifest and preflight check the new column, FK, reply guard,
web INSERT privilege and realtime disclosure prohibition. Run existing before-
migration, after-migration and actual-runtime-role preflight procedures.

Deploy reply-aware web readers/writers with `CHAT_MESSAGE_REPLIES_ENABLED=false`
first. Drain incompatible web processes and old browser clients before enabling
`true` on every writer. Mixed old writers do not include the relationship in their
idempotency comparison, and old browser clients cannot conceal quoted content
correctly. Do not enable creation until that mixed-client window has ended.
Stored replies remain readable with creation off. Invalid flag strings fail closed.

Rollback creation by setting the flag false on all writers; retain migration 037,
relationship data, narrow grants and reply-aware readers/idempotent replay code.
Do not return to pre-021 binaries while stored replies or unknown reply attempts
exist. Prefer a compatible forward fix or controlled shutdown. Dropping the
column loses relationships; it is not an automated rollback. This change does
not deploy or verify production. See [qualification](ts-chat-021-handover.md).

## Room mentions

Use the earlier Railway drain, backup and before-migration preflight procedures.
Run the migration service through `038_chat_room_mentions.sql` after 037. Keep
creation disabled while updating grants. Replace the example names with the
actual application schema and restricted service roles.

```sql
GRANT SELECT ("mentionSpans","mentionRecipients"), INSERT ("mentionSpans")
  ON application_schema.chat_room_message TO web_writer;
GRANT SELECT ("mentionRecipients")
  ON application_schema.chat_room_message TO realtime_reader;
```

The trigger derives the recipient set. No role needs INSERT on that column.
Do not grant realtime access to message bodies, occurrences or client UUIDs.
Push and email roles need no changes. Verify the catalogue and both runtime
roles with the existing after-migration preflight. Confirm denied reads as well
as positive grants. Check the partial index build and lock duration on a
representative copy before scheduling the migration.

Deploy **all realtime readers first**, verify readiness and drain older readers
before web users can save mentions-only preferences. An older reader would treat
that choice as all messages and could ignore its timed mute. Deploy web with
`CHAT_MESSAGE_MENTIONS_ENABLED=false`. Drain old writers and refresh browser
sessions before enabling creation on all web instances. Older writers compare
only body and reply for replay. Older browsers cannot interpret the new private
alert or preferences. Test a private alert and a blocked participant using
fictional accounts.

Rollback creation by setting the flag to false everywhere. Retain migration 038,
narrow grants, compatible clients, preference enforcement and replay-aware code.
Use a compatible forward correction or drain affected traffic if those services
cannot be maintained. Do not drop stored relationships or reset preferences.


## TS-CHAT-023 room message pins

Keep `CHAT_ROOM_PINS_ENABLED=false` on web and set
`CHAT_ROOM_MAX_PINNED_MESSAGES=5` consistently across instances. Only the
literal flag `true` and an integer from 1 through 20 enable the feature. The
default maximum is five. Invalid values disable pins. A lower maximum blocks
additional pins until space is available and preserves existing pins.

1. Rehearse on a disposable copy, back up, run the before-migration preflight
   and drain writes, including moderation. Migration 039 takes locks on
   existing audit and message tables. Its invoker trigger runs on moderation
   removal even with the feature disabled.
2. Apply `039_chat_room_message_pins.sql` after 038, then
   `040_chat_room_platform_pin_review.sql` and
   `041_chat_room_protected_pin_retirement.sql` using the migration service
   at `READ COMMITTED`. Apply 041 even with pin creation disabled.
   Migration 040 extends the audit event check for the explicit administrative
   review purpose. Allow for a lock and validation scan of the audit table.
   Migration 041 validates the audit constraints and installs guards on
   pin activation and case protection. It retires legacy protected pins in
   room order using a work table dropped before commit. Each repair advances
   the pin revision, records system audit evidence and queues a normal pin
   hint. Rehearse the audit scan, lock window and notification volume before
   rollout. Use the existing room lock order and read-committed transactions
   for writes. Fixed snapshots can miss a concurrent change and are refused.
   Neither 040 nor 041 requires new grants. Retain the restricted privileges
   below, replacing the example schema and role with application identifiers.

```sql
GRANT SELECT ("roomId","messageId","createdAt",active,revision),
      INSERT ("roomId","messageId","pinnedByIdentityId",revision),
      UPDATE ("pinnedByIdentityId","createdAt",active,revision)
  ON application_schema.chat_room_message_pin TO web_writer;
GRANT UPDATE (category) ON application_schema.chat_room_moderation_case TO web_writer;
GRANT INSERT ("pinMessageId")
  ON application_schema.chat_room_audit_event TO web_writer;
```

3. The existing moderation report upsert also updates category for safeguarding escalation. Verify the column grant above. Run after-migration preflight with each runtime role and verify removal
   and protection each retire an active pin with the restricted writer.
   Confirm zero active pins joined to protected cases on room and message.
   Keep audit append-only.
   No extra trigger EXECUTE, pin DELETE or realtime, email or push grants
   are required. Keep pin history and audit data inaccessible to realtime.
4. Roll out realtime first and confirm listener readiness. Drain old readers
   before activation. Roll out web with pins disabled, resume writes, refresh
   old browser sessions, then enable consistently across web replicas.
   Test owner, ordinary reader, blocked and newly admitted accounts in a
   fictional room. Check recovery and moderation before wider rollout.
5. To roll back, disable the flag on all web instances and refresh clients.
   Leave migrations 039 through 041, grants, guards and audit rows in place.
   Keep retirement active and never reverse the repair by reactivating pins.
   Drain writers before reverting binaries and use a forward migration for
   any schema correction. See the [handover](ts-chat-023-handover.md).

## Group message reactions (042)

For TS-CHAT-024A, include the [043 rollout](#reaction-eligibility-correction-043) before enabling reactions.

1. Keep `CHAT_MESSAGE_REACTIONS_ENABLED=false` on Railway web and realtime.
   Set `CHAT_MESSAGE_MAX_REACTIONS_PER_USER=3` and
   `CHAT_MESSAGE_REACTION_LIMIT_PER_MINUTE=60` on web. Drain writers, take a
   recoverable backup and run the database before-migration preflight above.
2. Apply `042_chat_room_message_reactions.sql` after 041 through the normal
   migration service. Plan for the check constraint validation on the room
   rate-limit table. Apply these incremental grants before resuming writes.
   Substitute the actual schema and principals. Invoker triggers need the web
   grants even with reactions disabled. Realtime readiness checks routing
   access. Keep the existing user, membership and moderation grants.

```sql
GRANT SELECT ("roomId","messageId","reactorIdentityId","admissionAt","reactionCode",active,revision,"routeId"),
      INSERT ("roomId","messageId","reactorIdentityId","admissionAt","reactionCode",revision),
      UPDATE (active,revision,"routeId")
  ON application_schema.chat_room_message_reaction TO web_writer;
GRANT SELECT ("roomId","messageId","reactorIdentityId","routeId")
  ON application_schema.chat_room_message_reaction TO realtime_reader;
```

3. Run the database, realtime and web after-migration checks under their
   respective roles. Check the new triggers in the deployment manifest.
   Confirm that realtime cannot read the admission, code, active flag or
   revision. Neither service needs DELETE or trigger function EXECUTE.
4. Roll out realtime, then web. Verify listener health, restricted writer
   moderation and membership removal. Retire old instances before enabling
   realtime processing, then enable web consistently and refresh clients.
   Check the [manual acceptance list](ts-chat-024-handover.md#manual-acceptance).
5. To disable, switch off web creation and presentation first, refresh open
   sessions and then disable realtime handling. Keep 042, grants, stored
   rows and withdrawal triggers in place. Drain before reverting binaries
   and use a reviewed forward migration for any database correction.

## Reaction eligibility correction (043)

Keep reactions disabled on web and realtime during the transition. For an
existing rollout, disable web first, refresh active clients and drain writers.
Follow the backup and database before-migration checks above. Apply
`043_chat_room_reaction_eligibility.sql` through the migration service after
042. It replaces the invoker function used by the existing triggers. Keep
the same restricted grants. The deployment manifest checks its new body.

Run the database, realtime and web after-migration checks. Roll out all
realtime instances before web, then refresh old clients. Older listeners
cannot interpret the new internal event and older browsers ignore the new
reset. Confirm readiness and test a readable message with no selections
and one with only a blocked reactor in staging. Enable realtime first and
then web. If rollback is necessary, disable web, refresh sessions and
disable realtime. Leave 043 and all retirement guards in place. Use a
forward fix before re-enabling. No new configuration is needed.

## Private saved messages (044)

1. Back up the database and check the reviewed baseline through 043. Keep
   `CHAT_MESSAGE_BOOKMARKS_ENABLED=false` on both Railway services.
   Configure the web limit (`CHAT_MESSAGE_BOOKMARK_LIMIT=1000`, range 1–1000)
   and mutation budget (`CHAT_MESSAGE_BOOKMARK_LIMIT_PER_MINUTE=60`, range
   1–300). Use decimal integers without signs, spaces or leading zeros.
2. Drain writers. Complete the database before-migration preflight and apply
   `044_chat_room_message_bookmarks.sql` with the migration service. The new
   triggers run with caller permissions even with bookmarks disabled. Before
   resuming writes grant the web role the following access, substituting the
   deployed schema and role.

```sql
GRANT SELECT,
      INSERT ("roomId","messageId","ownerIdentityId","admissionAt"),
      UPDATE (active,revision,"admissionAt","savedAt")
  ON application_schema.chat_room_message_bookmark TO web_writer;
```

3. Verify database, web and realtime after-migration preflight against the
   updated manifest. Deny DELETE and direct trigger function execution.
   Realtime, push and other workers need no bookmark table access. Confirm
   retirement on moderation and membership withdrawal with the web role.
4. Deploy the realtime binaries before web. After replacing old instances,
   verify listener recovery, then enable realtime processing before enabling
   web. Refresh existing clients and run the [acceptance checklist](ts-chat-025-handover.md#manual-acceptance).
5. To roll back, disable web, refresh open clients, then disable realtime.
   Keep migration 044, its privileges, triggers and references. Drain writers
   before binary rollback and check manifest compatibility. Use a reviewed
   forward migration for repairs. Never restore retired associations.

## Group message editing (045)

1. Check backups and run database preflight against the ledger through 044.
   Leave `CHAT_MESSAGE_EDITING_ENABLED=false` on web. Supply all three
   decimal integers explicitly, without leading zeros, spaces or signs.

   | Web variable | Recommended value | Allowed |
   | --- | ---: | ---: |
   | `CHAT_MESSAGE_EDIT_WINDOW_MINUTES` | 15 | 1–60 |
   | `CHAT_MESSAGE_EDIT_MAX_REVISIONS` | 5 | 1–20 |
   | `CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE` | 20 | 1–120 |

   Enabling requires the literal `true` and all three valid limits. Invalid
   settings turn off participant editing and history. Lowering a limit leaves
   existing evidence and current content in place.
2. Drain web writers and the chat content cleanup worker. Apply
   `045_chat_room_message_edits.sql` once with the migration service.
   Plan for exclusive locks on the rate, report and short-lived spam metadata
   tables, including replacement of the latter's primary key. Use the matching
   deployment manifest and preserve all existing grants. Substitute actual
   identifiers in this grant template.

```sql
GRANT SELECT, INSERT ("messageId","roomId",revision,"actorIdentityId",
                      "clientEditId",body,"mentionSpans")
  ON application_schema.chat_room_message_revision TO web_writer;
GRANT SELECT ("messageRevision"), INSERT ("messageRevision")
  ON application_schema.chat_room_message_report TO web_writer;
GRANT SELECT (revision), INSERT (revision)
  ON application_schema.chat_room_content_acceptance TO web_writer;
GRANT SELECT (revision)
  ON application_schema.chat_room_content_acceptance TO content_maintenance;
```

3. Deny UPDATE, DELETE, TRUNCATE and direct trigger execution on the new
   evidence store. Realtime, maintenance and push workers need no access to
   revision rows. Check database, web and realtime after-migration preflight
   with their own credentials. Verify cleanup with its restricted login.
4. Roll out the compatible cleanup worker, realtime and web in that order.
   Keep editing off until all readers support revisions, drain old instances
   and refresh old tabs. Verify history, sending, moderation, search and
   unchanged access without edit actions. Enable on web only, refresh clients
   and follow the [acceptance checks](ts-chat-026-handover.md#manual-acceptance).
   The listener understands edit invalidations regardless of the web flag.
5. For rollback disable the web flag on all instances and refresh sessions.
   Retain 045, its grants, the compatible listener and the revised readers,
   reporter and cleanup code. Once even one revision exists an earlier web
   binary can expose superseded originals and associate reports incorrectly.
   Old cleanup code can also group separate acceptances. Use a compatible
   flag-off release or forward repair. If unavailable, take chat offline
   while repairing. Never delete revisions, rewrite originals or roll the
   database back to discard accepted evidence.

## Group file release (TS-CHAT-027)

Require the application, database-and-smoke and attachment-security jobs
to pass for the reviewed revision. The [automated security suite](ts-chat-027-handover.md#automated-security-testing-ts-chat-028)
uses disposable PostGIS, MinIO and ClamAV. Production enablement still needs
separate Cloudflare R2 staging qualification and explicit release approval.

Before starting a monitored worker, provision the [read-only monitor role](chat-attachment-operations.md#private-configuration)
and supply CHAT_ATTACHMENT_MONITOR_DATABASE_URL. Verify `npm run --silent chat:attachments:status`
from an independent private process. Check the queue and flags even during
rollback. Keep attachment diagnostics separate from web readiness.

Follow the [attachment runbook](ts-chat-027-handover.md) for limits, bucket
isolation, scanner settings, rollback and acceptance tests. Leave both feature
flags false throughout setup. Apply 046 after 045, then 047 with the migration
role. For an existing 046 installation, deploy compatible realtime listeners
and web clients before applying 047. Drain old listeners and refresh active
tabs before relying on independent withdrawal. The replacement trigger
function preserves the records, evidence and existing grants. Apply 048 after
047 in a lock window for the table constraint and partial index build. Drain
older workers first so retirements cannot bypass recording. Grant the new
worker write column and [monitor reads](chat-attachment-operations.md#private-configuration)
before starting updated workers or status checks. No historical backfill is
possible for ambiguous retirements. Leave 048 installed on rollback. Run preflight
against the updated manifest. Schedule the 046 ALTER TABLE during
a suitable lock window. Retain existing foundation grants. Substitute actual
restricted role and schema names below. Keep the web and worker roles
separate, with no inherited owner or public write rights.

```sql
GRANT SELECT ("attachmentIds"), INSERT ("attachmentIds")
  ON chat_room_message TO chat_web;
GRANT SELECT (id,"roomId","ownerId",admission,"sessionHash","requestId",name,
  kind,bytes,status,created,expires,received,reason,artifacts,"messageId",ordinal),
  INSERT ("roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,expires),
  UPDATE (status,checksum,"messageId",ordinal,published)
  ON chat_room_attachment TO chat_web;
GRANT SELECT ("ownerId",action,until_at,requests),
  INSERT ("ownerId",action,until_at,requests), UPDATE (until_at,requests)
  ON chat_attachment_rate_limit TO chat_web;
GRANT USAGE ON SCHEMA public TO chat_file_worker;
GRANT SELECT (id,kind,bytes,checksum,status,due,expires,attempts,lease,cleaned,"messageId"),
  UPDATE (status,due,attempts,lease,approved,artifacts,reason,cleaned,"processingFailure")
  ON chat_room_attachment TO chat_file_worker;
```

The existing web grant for chat_room_message must cover all original columns
for original-send comparison. The worker needs database CONNECT and the
application search path. Neither role needs attachment DELETE. Avoid granting
realtime or general maintenance access to file tables, attachment IDs,
worker credentials or storage. Revoke any inherited default grants and verify
effective column privileges. The preflight checks required web columns and
realtime leaks. Check the separate worker role using the integration test and
a staged canary. A worker health check alone cannot prove update privileges.

Provision private storage, scanner and worker, check cleanup, deploy compatible
realtime then web readers, validate with delivery first, and enable uploads
last. Run the normal database, web and realtime preflights above. Roll back by
pausing uploads while retaining compatible readers and durable evidence.
