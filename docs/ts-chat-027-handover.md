# TS-CHAT-027 · Group message attachments

Group participants can attach educational files to a new message or reply.
Selection, drop and image paste share one composer. Each staged item shows
progress, a security check, readiness or a recoverable error. Only the verified
sender can preview a ready image before sending. The accompanying message
provides the accessible image description. Add a meaningful description even
when the image filename looks descriptive. No file goes to private messaging.

## Data flow and failure boundaries

```mermaid
flowchart LR
  C[Room composer] -->|session and room context| W[Next.js file routes]
  W -->|reserve and finalise| P[(PostgreSQL)]
  W -->|bounded spool and conditional PUT| Q[(Private quarantine)]
  P -->|leased job| J[Worker]
  J --> I[Single processing child]
  Q -->|read and verify| I
  I <-->|private INSTREAM| A[ClamAV]
  I -->|verified outputs| S[(Private approved objects)]
  J -->|proof and lease check| P
  W -->|atomic message and ordered references| P
  P -->|existing message hint| R[Realtime service]
  R -->|reconcile| C
  S -->|hash check and fresh authority| W
  W -->|private no-store response| C
```

**Limits.** Three files, 10 MiB each and 25 MiB combined. One identity can
reserve six pending uploads and initiate ten per minute across rooms,
sessions and tabs. Ten rejected jobs in ten minutes pause new reservations.
The 100 MiB UTC daily budget counts live reservations once and charges bytes
at successful receipt, including later cancellations and invalid files.
A reservation spans at most two hours, normally 30 minutes. An abandoned
reservation releases capacity at expiry. Service failures leave a bounded
retry window, then release the byte budget. Initiation limits still apply.
Status checks allow 90 requests per minute, previews 180, downloads 30.
Investigations use the existing moderation budget. A 429 supplies Retry-After.
Text sending keeps its own limits. Each web process admits 12 transfers.
Budget private temporary disk for at least 120 MiB plus headroom per process.

**Persistence.** Migration 046 adds chat_room_attachment, chat_attachment_rate_limit
and chat_room_message."attachmentIds". Unique request keys and an account
advisory transaction lock serialise reservations. Membership admission,
session digest, owner, room, limits and expiry are rechecked at the required
steps. A PUT streams into a private temporary file while counting and hashing
bytes, then writes an opaque UUID-based object. No database transaction spans
the transfer. A failed completion leaves a durable cleanup record. The single
reservation row also represents a job. Queue and expiry indexes support
bounded sweeps and claims.

```text
reserved → uploading → queued → scanning → ready → attached → withdrawn
                            ↖ retry ↙
unattached → rejected or expired → eligible object cleanup
```

The worker checks fresh signatures, streams the exact source through clamd,
validates its structure, scans transformed outputs and re-reads their bytes.
A digest and size for each artifact bind approval to the inspected bytes.
The typed ObjectStore adapter wraps the AWS JavaScript v3 S3 client. Keys
use chat/v1/{random UUID}/{source,download,thumb,preview}. A conditional PUT
prevents replacement. A previous partial attempt can only be reused after
exact re-verification. Failure never grants approval. Delivery rechecks the
entire selected object against its proof before releasing the first byte.
This adds disk I/O and first-byte latency. The web process does not concatenate
the file into a Buffer. The worker does, in a separately timed child.

**Publication.** The normal send transaction acquires canonical locks and
locks ready files in ID order. The association trigger checks the room, owner,
current join timestamp, expiry, total and every requested ID, then records
the original order. Failure rolls back the whole message. Empty original text
requires a valid association. Retrying a client message ID compares the
original text, mentions, reply and ordered IDs, even after an edit. Editing
can add or revise accompanying text within existing rules. No attachment
mutation passes through the edit API. The report's text revision and the
message's immutable file association identify the evidence.

## File policy

| Input | Allowed subset |
| --- | --- |
| JPEG, PNG, WebP | Single-frame 8-bit sRGB or greyscale, up to 25 MP and 10,000 pixels per side. Sharp rotates and re-encodes without EXIF, GPS or embedded thumbnails. Downloads fit 4096 px, WebP previews 1280 px and thumbnails 320 px. |
| PDF | Parsed with @cantoo/pdf-lib. Up to 500 pages. Reject encrypted, invalid, active, embedded, external and interactive objects under the static policy. |
| DOCX, XLSX, PPTX | Bounded ZIP and namespace-aware XML inspection using yauzl and saxes. Require a matching document, content declaration and root relationship. Reject embedded binaries including ordinary media, macros, external relationships, formulas, DTDs and unsupported parts. At most 256 entries, 4 MiB per part, 24 MiB expanded and constrained nesting and compression. |
| TXT | Strict UTF-8, nonempty, no binary controls or detected markup and script constructs. Serve as a download. |

The extension and browser MIME must agree. Unsupported formats, including
SVG, general archives, legacy Office and animated images, fail closed.
Names are NFC-normalised, checked against content policy at reservation and
publication, and replaced with a generated display name when unsuitable.
Paths, bidi controls and header controls are rejected. The original name is
never a storage key. File bodies are never search input.

## Access matrix and realtime behaviour

| Caller or state | Allowed operations |
| --- | --- |
| Current sender with posting authority | Reserve, upload, query own staged status and request verified staged thumbnails. Cancellation checks ownership and context. |
| Current reader | Only attached files on visible messages within this admission, with no bilateral block, removal, protection or independent withdrawal. Read-only room access follows ordinary room policy. |
| Prior member, invalid session, expired room or ineligible actor | No participant bytes, even for one's own upload. |
| Room staff or unrelated administrator | No additional file rights through a room role. |
| Platform administrator with current case authority | Inspect the specific case and download the approved file via a separate reasoned, audited POST. No source, rejected or withdrawn object. |
| Realtime service | No attachment table access or storage credentials. |

The same-origin routes sit under /api/chat-rooms/{roomId}/attachments.
POST initiate, PUT {id}/content, POST status and POST {id}/cancel manage
staging. GET {id}/staged, thumb, preview and download require the current
room context. Case evidence uses POST {id}/evidence with case, revision
and reason. Delivery checks authority again after private spooling. HEAD
and byte ranges are unsupported. Responses use private no-store, nosniff,
a restrictive sandbox CSP and attachment disposition for downloads.
No public URLs, document embedding or image optimiser are involved.

A message creates one ordinary message event. Processing, preview and file
download do not publish messages. Existing notification copy is generic.
History and reconciliation project cards in one batched query per collection.
Filename search uses a partial GIN index and the current visibility predicates.
Bookmarks, pins and replies use neutral attachment indicators. A protection,
removal or access change withdraws participant cards and closes their mounted
viewers.
No wire event contains filenames, keys, progress or bytes. Client status checks
batch the sender's pending IDs with bounded backoff and a manual check option.
No new socket is opened. Pending File objects are in memory only. A full tab
reload discards the selection and abandoned reservations expire.

## Active sessions after TS-CHAT-027A

**Independent withdrawal.** Migration 047 replaces the attachment guard in
place. On commit it sends `chat.room.attachment_withdrawn` to the realtime
listener with the room and message IDs. The existing audience check routes
an opaque protected-content reset to authorised viewers. Ordinary edits keep
their coalesced refresh. Withdrawal does not create a message or unread event.

The reset immediately hides attachment cards and search snippets, closes
previews, aborts pending reads and releases object URLs. The signal omits
file IDs, so unaffected files in that view are hidden too until a fresh
authorised read restores them. Older history and search responses cannot
restore them. Rate limits use existing paced reconciliation. After service
or session failures, use **Check access again** when offered.

**Upload retry.** A 429 during reservation, transfer or status checks
shows a retry time. The room's controls automatically unlock after the
bounded Retry-After delay (1–300 seconds, five seconds for invalid hints).
Retry keeps the selected File, order and request ID. A confirmed expired
reservation allows one replacement per attempt. Only a reserved upload
needs a byte transfer. Users can remove a file while waiting.

**Upload rollback.** A temporary access check pauses status reads and keeps
the draft and selections. A verified sendable room with no upload limits
stops uploads and shows the unavailable files. Remove them explicitly to
send text with Enter or Send. After re-enabling, check retained approvals or
retry interrupted uploads. Room departure, identity loss and permanent
denial retire the queue. With `CHAT_ATTACHMENTS_ENABLED=false`, explicitly
set `CHAT_ATTACHMENT_DELIVERY_ENABLED=true` to retain authorised delivery.

Regression coverage includes controlled clocks and delayed responses in
`chat-attachments-recovery.test.ts` and `chat-message-moderation-client.test.ts`,
transactional withdrawal and delivery checks in `chat:test:attachments:db`
and real browser exercises for independent withdrawal, stale preview bytes,
keyboard retry, draft preservation and text submission during rollback in
`chat:test:attachments:browser`.

## Automated security testing (TS-CHAT-028)

The Verification workflow runs three independent jobs on pull requests and
pushes to main.

| Job | Checks |
| --- | --- |
| `application` | Unit and protocol tests, lint, TypeScript and both builds. Includes scanner timeouts, malformed replies and stale signatures. |
| `database-and-smoke` | Migrated PostgreSQL/PostGIS fixtures, permissions, evidence, withdrawal, quota, worker lease exhaustion, deployment preflight and performance smoke. |
| `attachment-security` | Private MinIO, real ClamAV, isolated worker children and authenticated Chromium sessions against the production-mode test build and realtime listener. |

### Reproduce the third job

Use a dedicated checkout with Node 24, npm, Docker with Linux containers,
Compose v2 supporting `up --wait` and a local socket or Windows named pipe.
Leave Docker endpoint overrides unset. Allow several GB for the MinIO Go
build, ClamAV and Chromium. Use a clean checkout without deployment env
files. Stop other builds and dev servers in this checkout first. The suite
runs a normal Next build with a temporary public realtime origin.

```sh
npm ci
node node_modules/playwright-core/cli.js install --with-deps --no-shell chromium
npm run chat:test:attachments:ci
```

On Windows, the runner also looks for Chrome and Edge. To use another
compatible local installation set `CHAT_TUTOR_BROWSER_EXECUTABLE` to its
executable. Add `-- --with-db` to the npm command to include the attachment
database regressions before storage and browser tests. CI already runs
those in the second job. The individual commands below remain available.

The runner generates a Compose project ID, credentials, private test buckets
and loopback ports. It uses `compose.attachments.yaml` with a CI overlay and
a disposable `tutorseekers_chat_test` database. The browser fixture applies
migrations in a fresh owned schema, creates a limited realtime role and
drives the normal worker one job at a time. No separate worker, cloud
account or repository secret is needed. Do not start a competing worker.

**Definitions.** The [official ClamAV image](https://docs.clamav.net/manual/Installing/Docker.html)
includes signed databases. The runner verifies the bundled daily CVD with
sigtool and runs foreground FreshClam once if it is at least 60 hours old.
An empty or invalid bundle fails setup. There is no shared signature volume
or Actions signature cache. Before testing, the application checks PING
and the loaded VERSION timestamp against the existing 72-hour ceiling.
Tests require clean text acceptance and detection of the harmless EICAR
fixture. Browser coverage includes rejection in quarantine, blocked
publication and download, cleanup of abandoned objects, retention of
withdrawn evidence and CHAT-R66 through CHAT-R68.

**Failures and disposal.** Each stage reports timing. A nonzero exit,
timeout, missing test summary, skipped test or unhealthy service fails the
run. Diagnostics include service health and filtered failure details.
No private logs, screenshots, cookies or uploads are archived. If image
or signature retrieval fails, check Docker, Go module and FreshClam CDN
availability, rate limits and the host clock. Retry after the outage or
advertised cooldown. Keep signature validation enabled. For browser failures
check the executable and Linux libraries. Confirm the web and realtime
ports are free and that Docker has enough memory.

Normal exit, failure and handled interruption run project-specific teardown.
Actions also attempts cleanup in an always step. After an abrupt host stop,
use the exact generated ID printed by that run with
`node --import tsx scripts/chat-attachment-ci.ts --cleanup <project-id>`
in the same checkout and Docker context. The command removes that project's
containers, disposable volumes and temporary directory. Docker build layers,
images and standard build output remain reusable. Never deploy this test build.

Passing CI does not authorise production enablement. MinIO exercises the
adapter and privacy controls locally. Qualify private Cloudflare R2 access,
credentials, conditional writes, network policy, retention, alerts, scanner
updates and rollback in staging before production review.

## Local setup

Use Node 24, npm ci, the existing isolated PostgreSQL/PostGIS workflow and
the compatible realtime service. The optional Compose file is independent
of the default stack. Allow several GB of Docker memory for the Go build,
signature updates and scanner. On a constrained host build MinIO first and
run freshclam before starting clamd. Keep other project volumes separate.
Use an ignored .env.attachments.test with unique random local credentials.
Export its values into the test process as well as Compose. Do not reuse
application production configuration.

```dotenv
CHAT_ATTACHMENTS_ENABLED=true
CHAT_ATTACHMENT_DELIVERY_ENABLED=true
CHAT_ATTACHMENT_INTEGRATION=isolated
CHAT_STORAGE_PROVIDER=s3
CHAT_STORAGE_ENDPOINT=http://127.0.0.1:64920
CHAT_STORAGE_REGION=us-east-1
CHAT_STORAGE_FORCE_PATH_STYLE=true
CHAT_STORAGE_ACCESS_KEY_ID=<random-local-id>
CHAT_STORAGE_SECRET_ACCESS_KEY=<random-local-secret>
CHAT_STORAGE_QUARANTINE_BUCKET=chat-test-quarantine
CHAT_STORAGE_PUBLISHED_BUCKET=chat-test-published
CHAT_MINIO_PORT=64920
CHAT_ATTACHMENT_SCANNER_HOST=127.0.0.1
CHAT_ATTACHMENT_SCANNER_PORT=64921
CHAT_ATTACHMENT_SCAN_TIMEOUT_SECONDS=60
```

```sh
docker compose --env-file .env.attachments.test -p chat-files-test -f compose.attachments.yaml up -d --build --wait minio
docker compose --env-file .env.attachments.test -p chat-files-test -f compose.attachments.yaml run --rm -T --no-deps --entrypoint freshclam scanner --foreground --stdout
docker compose --env-file .env.attachments.test -p chat-files-test -f compose.attachments.yaml up -d --wait scanner
node --env-file=.env.attachments.test --import tsx scripts/chat-attachment-buckets.ts
node --env-file=.env.attachments.test --import tsx --test tests/integration/attachment-storage.test.ts
```

The bucket helper accepts loopback path-style endpoints only. Integration
tests also require the isolated marker and loopback scanner. The browser
suite requires the existing CHAT_TEST_DATABASE_URL, CHAT_LIVE_BROWSER_WEB_URL
and CHAT_LIVE_BROWSER_REALTIME_URL fixture settings, available Chromium,
web and realtime builds, and exported local service values. It drives the
worker against its own test schema. Do not run another worker on that schema.
Use npm run chat:test:attachments, then :db, :storage and :browser variants
serially. Use npm run perf:chat-attachments with the disposable chat test DB.
For interactive development use different credentials, ports, buckets and
Compose project, export the settings to web and worker, supply the separate
CHAT_ATTACHMENT_WORKER_DATABASE_URL and run npm run chat:attachments:worker.
Stop only the test project with the following command. The volume option
destroys its disposable files and signatures.

```sh
docker compose --env-file .env.attachments.test -p chat-files-test -f compose.attachments.yaml down -v
```

## Railway and Cloudflare rollout

1. Start with a staging project. Back up PostgreSQL and rehearse restore.
   Run the database preflight. Follow the [046 through 048 deployment sequence](chat-production-deployment.md#group-file-release-ts-chat-027),
   including the worker drain and [monitor grants](chat-attachment-operations.md#private-configuration).
   Keep realtime off both tables. Verify web cannot set approvals and the
   worker cannot read user, case or message content.
2. In the Cloudflare account open R2, provision two new private buckets
   exclusively for this environment and group chat. Leave public access,
   public domains and browser CORS disabled. Do not apply blanket expiry
   rules. Create dedicated credentials limited to those buckets. Set
   CHAT_STORAGE_ENDPOINT to the account's HTTPS S3 API endpoint,
   CHAT_STORAGE_REGION=auto, CHAT_STORAGE_PROVIDER=s3 and
   CHAT_STORAGE_FORCE_PATH_STYLE=true. Supply the two bucket names and the
   CHAT_STORAGE_ACCESS_KEY_ID and CHAT_STORAGE_SECRET_ACCESS_KEY as Railway
   service secrets. No NEXT_PUBLIC variables. Use separate web and worker
   keys. The web needs source create and approved read. Processing needs
   source and approved read, approved create, and bounded cleanup needs
   deletes in both. Inventory alone needs list. Where provider tokens are
   broader than that matrix, isolate these two buckets, restrict access to
   the services, review the residual privilege and consider a policy-enforcing
   storage gateway before launch. Prove conditional creation, signed reads,
   anonymous denial and re-reads with fictional canaries on staging R2.
   [R2 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/).
3. Create a private Railway ClamAV service using a vetted image digest,
   persistent signatures and freshclam updates. Do not generate a public
   domain or TCP proxy. Permit only trusted worker traffic. Configure
   StreamMaxLength 16M, MaxFileSize 32M, MaxScanSize 128M, AlertEncrypted
   and AlertExceedsMax. Check effective settings and the
   [clamd protocol](https://docs.clamav.net/manual/Usage/ClamdProtocol.html).
   Allow memory for full reloads. Start capacity testing around 4 GiB
   for the scanner, then size from measured peaks including updates.
   Private clamd TCP has no application-layer authentication or encryption.
   Set CHAT_ATTACHMENT_SCANNER_HOST to the private service hostname and
   CHAT_ATTACHMENT_SCANNER_PORT to 3310. Cap CHAT_ATTACHMENT_SCAN_TIMEOUT_SECONDS
   at 60. No scanner access is required from browsers.
4. Build the worker from this repository with Node 24, tsx, Sharp and the
   pinned lockfile. Run npm run chat:attachments:worker with its restricted
   CHAT_ATTACHMENT_WORKER_DATABASE_URL. Enforce a container CPU and memory
   budget and deny unneeded network egress. Start with one replica. Use
   npm run chat:attachments:worker -- health to test both buckets, PING
   and VERSION. Signatures older than 72 hours or implausibly future-dated
   fail readiness. Check an isolated clean canary, rejection and cleanup.
5. Deploy the compatible realtime and web builds. Keep existing origin,
   session and database settings. Ensure the reverse proxy permits binary
   PUT bodies, propagates aborts, allows the bounded deadlines and never
   caches protected files. Set CHAT_ATTACHMENT_DELIVERY_ENABLED=true on
   compatible readers first, then CHAT_ATTACHMENTS_ENABLED=true on web and
   worker with delivery enabled. Configure all replicas consistently.
   The safe template defaults both to false. If omitted, delivery follows
   the upload switch, so set both explicitly.
6. Keep CHAT_ATTACHMENT_MAX_BYTES=10485760, CHAT_ATTACHMENT_MAX_FILES=3,
   CHAT_ATTACHMENT_MAX_TOTAL_BYTES=26214400, CHAT_ATTACHMENT_DAILY_BYTES=104857600,
   CHAT_ATTACHMENT_UPLOADS_PER_MINUTE=10 and CHAT_ATTACHMENT_PENDING_TTL_MINUTES=30
   unless a tested policy requires stricter limits. All values are decimal
   integers. A higher database ceiling cannot be enabled by changing the UI.
   Do not set CHAT_ATTACHMENT_INTEGRATION on deployed services.

## Operations, recovery and cost

Processing claims a single due job with SKIP LOCKED, a fresh lease and a
four-minute deadline. An isolated child has a 256 MiB JS heap setting,
150-second abort and 165-second kill deadline. Native allocations still need
a service memory ceiling. The child environment excludes the database URL
and session secret. Only the current lease may commit approval. Operational
failures retry with a delay up to three attempts. A completed scanner verdict
must be an exact clean reply. Restarting the worker permits expired leases to
be reclaimed. An expired last attempt becomes terminal.

The same worker schedules cleanup every minute. The report, cleanup, once,
health and inventory modes are available through npm run chat:attachments:worker
-- MODE. Report is read-only. Inventory compares private prefixes with
PostgreSQL in pages of 250, emitting counts only. Use a list-capable operator
credential. Investigate unknown keys separately, including a database restore
or an old deployment, before any destructive manual action.

Cleanup marks up to 50 abandoned jobs terminal, leases up to ten object
families after a grace period and confirms eligibility again before deletion.
The durable row precedes every supported object write. This covers partial
uploads and derivatives left behind by crashes. Deletion is idempotent and
failures can retry after lease expiry. Published, removed, protected and
independently withdrawn files and originals are retained indefinitely until
an authorised policy and legal-hold review permits disposition. There is no
automatic participant evidence deletion. Back up the database and both
buckets consistently. Unknown objects are reported only. Monitor private
scratch space and recycle crash leftovers outside live requests.

For TS-CHAT-029 see the [operational guide](chat-attachment-operations.md)
for the monitor role, worker transition logs, CLI, thresholds and recovery.
Use `npm run --silent chat:attachments:status` with private service variables.
After migration 048, TS-CHAT-029A also reports recent terminal processing
failures for 15 minutes by default, even after physical cleanup or a rollback
of feature flags. Apply the updated worker and monitor grants before rollout.
The inventory and byte report remain separate.
Operators must arrange independent scheduling and external alert delivery.

Alert on scanner freshness, failed health, backlog age approaching reservation
expiry, repeated processing failures, rising rejection and 429 rates, sustained
worker restarts, cleanup failures and orphan counts. Track pending and
reclaimable bytes via report. Aggregate the received and pending byte counters
without sending identifiers or filenames to telemetry. Work logs expose
outcomes and counts only. Forecast storage from daily accepted bytes times
retention plus originals, approved copies, previews, temporary jobs, backups
and any additional versions. Include object requests for re-verification,
application transfer traffic, CPU, scanner RAM and persistent signature disks.
Check current account rates before enabling the feature.

**Rollback.** Pause uploads on web and worker, retain delivery for approved
history and keep cleanup available. For emergency withdrawal disable delivery
on every reader, drain old instances and refresh active clients. Retain 046 and 047,
grants and compatible message readers. Avoid rolling back to a writer or
reader that assumes every message has non-empty text. Preserve buckets and
audit evidence. Resolve the underlying incident and repeat staging checks
before re-enabling.

**Residual risk.** File scanning cannot establish whether a worksheet is
appropriate for children or contains contact details. File format parsers,
antivirus signatures and plain-text heuristics have limits. Strict validation
rejects some ordinary files. A subprocess bounds time and heap but does not
provide an OS security sandbox. Verify production isolation, memory, scanner
configuration, retention and incident response separately. A download
already made cannot be recalled. Revocation cannot erase bytes already
received by a device. A disabled service flag takes effect on requests after
configuration rollout. The local MinIO build uses a fixed upstream source
release solely for development and tests. Review upstream maintenance and
image provenance before changing that choice.

## Performance qualification

Single local observations on an isolated PostgreSQL 17/PostGIS fixture,
1,000 members, 10,000 messages and 5,000 synthetic approved metadata rows
on 2,500 messages. The test exercises actual association triggers, edits,
admin pin review, saved messages, removal and protection. These are
diagnostics from one run, with no shared-runner latency threshold.

| Operation | Elapsed ms |
| --- | ---: |
| Initial 50 rows | 34.34 |
| Older page | 38.38 |
| Current metadata query | 2.06 |
| Reconcile | 47.08 |
| Single participant authorisation | 20.43 |
| Saved filename search | 19.58 |
| Existing text search / expanded text search | 6.79 / 8.18 |
| Common filename search | 25.71 |
| Four concurrent 10 MiB generated text spools | 121.39 |
| Cleanup of ten expired reservations with mock deletes | 60.20 |

EXPLAIN ANALYZE on the same fixture measured 1.212 ms and 317 shared
hits for the original text query, 2.633 ms and 460 hits after adding the
filename branch. Both used the room sequence index. The filename query
used the attachment GIN and message/ordinal indexes and took 24.356 ms
with 25,689 hits. A common filename term can still be costly. Check
production term distribution and timeouts before enabling at scale. The
card query accepts an array of visible message and reply IDs in one trip,
with no object reads in pagination. Storage calls scale with actual visible
thumbnails and requested files. The concurrent spool run observed 192,512
bytes of additional RSS at completion samples. This is neither continuous
peak measurement nor end-to-end network throughput. Fixture files use a
reused 64 KiB text chunk. Worker parsing, real storage and scanner costs
are separate from these timing results.

The live integration run also uploaded two separate 1 MiB generated text
files to local MinIO in parallel and ran two processing children against
ClamAV. Both matched the approved download digests in 3,416 ms total.
Sampling the parent every 10 ms observed a 1,818,624-byte RSS increase.
That excludes the children, object store and scanner. The scanner reached
about 923 MiB during local startup. The 2 GiB Docker VM became unavailable
during the initial overlapping setup. After recovery, staging the Go build
and freshclam update separately allowed the scanner to start.

## Manual acceptance before enablement

- [ ] Use a staging room with two members, a blocked member and an external
  account. Confirm the latter two cannot obtain file metadata or bytes.
- [ ] Check file picker, drop, image and ordinary text paste, keyboard and IME,
  multi-file rejection, progress announcements, cancel, retry, drafts,
  focus return and preview at 320 px, high zoom and with a screen reader.
- [ ] Send a file without text, edit the caption, retry the original request,
  bookmark, pin, search, reply and react. Check one unread increment and
  one generic notification on another authenticated device.
- [ ] Revoke a session, change admission and report a message while a
  viewer is open. Verify stale responses cannot restore the preview. Check
  authorised investigation, audit reason, restoration and independent
  file withdrawal. Check rejected originals remain inaccessible.
- [ ] Simulate storage and scanner outages, restart a worker and inspect
  backlog, cleanup, dry-run and inventory. Confirm private bucket access,
  exact-byte proof and the two independent feature switches in staging.

## Validation record

All local integrations used disposable, loopback-only services. The database
fixtures use isolated schemas and generated identities. No Railway or R2
resources were used. The application and database-and-smoke workflows run
the unit and database checks. Live scanner, storage and Chromium checks
are separate local gates.

- npm test passed 3,563 tests in the full local run during development.
  The focused final npm run chat:test:attachments run passed 13, including
  two subsequently added failure cases. The generated Office and PDF
  samples test the supported subset. The protocol tests simulate malformed,
  stale, stalled and ambiguous responses.
- npm run lint, messaging:typecheck, chat:typecheck, deploy:typecheck,
  realtime:typecheck, realtime:client:typecheck, perf:typecheck, build
  and realtime:build passed. The initial worker environment type error
  and browser fixture lint error were corrected and rechecked.
- npm run deploy:manifest regenerated the 046 reference. The standalone
  deployment-preflight.test.ts run passed 105 checks. Earlier runs during
  migration changes and build contention failed, including a 90-second
  parent timeout. The isolated rerun used the original timeout.
- Existing chat:test suites passed for content, search, replies, mentions,
  pins, reactions, bookmarks and edits. The respective :db runs passed
  11, 33, 39, 12, 26, 22, 19 and 20 tests. Live and moderation client
  regressions passed 35 checks.
- chat:test:attachments:storage passed three live tests. Clean text passed,
  the standard EICAR string was rejected, private objects denied anonymous
  requests, conditional overwrites failed, and reprocessed image outputs
  matched. Inventory used real keys and a simulated missing-row lookup.
- chat:test:attachments:browser passed with two authenticated Chromium
  participants, production Next and realtime builds, real MinIO, real
  ClamAV and isolated worker children. It covered invalid selection, drop,
  cancellation, image paste, text paste event handling, staged and received
  preview, draft and reply preservation, keyboard send, two documents
  without text, mobile width, exact download and live safeguarding withdrawal.
  This does not establish assistive technology compatibility on every device.
- chat:test:attachments:db passed 11 isolated tests using mock storage and
  scanner adapters. They include upgrade from 045, direct constraints,
  duplicate and edited sends, moderation, search, cross-room denial, quota,
  concurrent claims, restart and cleanup, lost membership, revocation and
  effective web and worker privileges. Early tests exposed a missing filename
  stem token and missing existing foundation grants in the test role. The
  role test retains normal text validation, trim and live event execution
  privileges. No attachment grant was widened to satisfy it.
- Existing browser suites passed for messages (9), edits (13), search (19),
  bookmarks (1), moderation (21), safeguarding (1), unread (20), notifications
  (16) and reliability (1). Two live runs failed at the immediate Jump to
  latest scroll assertion and subsequent shared-room scenarios. Explicit
  navigation now scrolls to the latest loaded row before the authoritative
  refresh. The unchanged live suite passed all 12 checks on the rebuilt app.
  Lint and chat type checking also passed after that adjustment.

The manual checklist is a release gate. Local tests do not verify hosted
infrastructure, real account data, every possible Office or PDF feature,
production recovery or formal accessibility conformance.
