# Attachment operations (TS-CHAT-029)

## First checks

Run from the repository root with Node 24 and the private service environment.
The command does not load a local env file. Capture stdout and the exit code
even on failure. Use the silent form for automation.

```sh
npm run chat:attachments:status
npm run --silent chat:attachments:status
npm run chat:attachments:worker -- health
```

The status command runs once, independently of the worker. It issues one
aggregate SELECT, private HeadBucket checks and ClamAV PING and VERSION as
needed. No upload, object read, inventory, deletion, heartbeat write, public
endpoint, browser timer or realtime subscription is involved. It works during
a worker outage. The existing health command still checks both buckets and
scanner readiness regardless of flags, requires worker configuration and
prints `Storage and scanner healthy` on success. It does not validate database
access, processing progress, write permission or retrieval integrity.

Use process supervision for liveness. Keep optional file readiness separate
from web and realtime readiness. Do not restart on scanner or storage alarms.
A running worker samples status between work iterations with one check in
flight, independent of the claim pool. Long scans or cleanup may delay the next
sample. It sends structured transition events on stderr, including startup,
shutdown, cleanup errors, exhausted retries, dependency and queue state and
recovery. The worker persists terminal failures with the lifecycle change.
Repeated identical states are suppressed per component. A status
sample or a log line does not send a page. No external alerts are configured.

On Railway, run the CLI separately on the private network with the same
effective flags and service endpoints. Schedule a non-overlapping check about
once a minute, alert separately on missed runs and capture exits 1 and 2.
Escalate critical results immediately. Investigate warnings on the first
sample, escalate persistent warnings to the service owner before expiry.
Monitor process restarts separately. Keep credentials out of command arguments,
client variables, CI output and incident tickets.

## Private configuration

Use the existing [deployment steps](chat-production-deployment.md#group-file-release-ts-chat-027)
through migration 048. The migration adds three nullable columns, a constraint,
a trigger and an index to the existing table. Prefer a dedicated login with database
CONNECT, an application schema search path and only these grants. Replace
schema and role names for your installation.

```sql
GRANT USAGE ON SCHEMA public TO chat_attachment_monitor;
GRANT SELECT (status,due,expires,received,attempts,reason,approved,cleaned,"messageId",
              "processingFailure","failureOccurredAt","failureRecordedAt")
  ON chat_room_attachment TO chat_attachment_monitor;
```

Set `CHAT_ATTACHMENT_MONITOR_DATABASE_URL` on the worker and independent
monitor. The fallback is `CHAT_ATTACHMENT_WORKER_DATABASE_URL` only. The
restricted worker needs UPDATE on "processingFailure" for retirement and
rejection. Only the trigger assigns the timestamps. For the fallback grant
the worker SELECT on received, reason, approved and all three failure fields
in addition to the normal worker grants. Missing grants fail the database
check. Never grant the monitor write access or reuse web credentials.

Use the existing private `CHAT_STORAGE_` settings for PROVIDER, ENDPOINT,
REGION, ACCESS_KEY_ID, SECRET_ACCESS_KEY, FORCE_PATH_STYLE, QUARANTINE_BUCKET
and PUBLISHED_BUCKET. Verify the provider permits the existing bucket HEAD
operation with your restricted key. No object enumeration is requested.
If a provider couples HEAD to list privileges, keep restrictions in place
and investigate the failed probe with the storage owner. Use private
`CHAT_ATTACHMENT_SCANNER_HOST`, `CHAT_ATTACHMENT_SCANNER_PORT` and the existing
`CHAT_ATTACHMENT_SCAN_TIMEOUT_SECONDS` limit. Keep freshclam active and
service clocks synchronised.

All optional settings below are positive decimal integers prefixed with
`CHAT_ATTACHMENT_`. Invalid settings produce unknown and exit 1. The worker
continues processing with its existing safety checks.

| Suffix | Default | Inclusive range and effect |
| --- | ---: | --- |
| FAILURE_WINDOW_SECONDS | 900 | 300–86400, measured from first recording |
| QUEUE_WARN_SECONDS | 120 | 1–7200, strictly below critical |
| QUEUE_CRITICAL_SECONDS | 300 | 2–7200 |
| SIGNATURE_WARN_HOURS | 48 | 1–71, warning at the boundary |
| EXPIRY_WARN_PERCENT | 80 | 1–99 of processing lifetime |
| LEASE_GRACE_SECONDS | 30 | 1–240 after lease end |
| CLEANUP_WARN_COUNT | 10 | 1–10000 eligible deletions, one default sweep |
| PROBE_TIMEOUT_MS | 3000 | 100–10000 per dependency, at most the overall timeout |
| STATUS_TIMEOUT_MS | 10000 | 200–30000 across all checks |
| MONITOR_INTERVAL_SECONDS | 60 | 15–3600 minimum between worker sample starts |

Processing lifetime runs from completed upload to the original reservation
deadline. The age thresholds are capped at 40% and 90% of that actual window
per job, including late uploads and shorter PENDING_TTL_MINUTES. They trigger
at equality. Monitoring cannot extend a lease, a reservation or signature
validity. The worker still rejects signatures older than 72 hours, over one
hour ahead of its clock or unverifiable. Exactly 72 hours is a warning.

## Interpretation

| Status | Exit | Interpretation |
| --- | ---: | --- |
| healthy | 0 | All required probes succeeded, no current queue alert |
| disabled | 0 | Both effective capabilities off, no outstanding alarm |
| degraded | 2 | Warning requiring investigation |
| unhealthy | 1 | Critical queue condition, required probe failure or missing required information |
| unknown | 1 | Monitor execution or settings failed |

The database is always required. Unavailable counts are null, never fabricated
zeros. Enabled upload requires delivery, both buckets and scanner. With only
delivery enabled, check approved storage. With both off, skip idle dependencies.
Any outstanding row requires both buckets for eventual cleanup. Uploads paused
with queued or leased work give at least a warning. Delivery defaults to
CHAT_ATTACHMENTS_ENABLED when CHAT_ATTACHMENT_DELIVERY_ENABLED is absent.
Explicitly setting delivery false overrides a true upload flag. Keep flags in
sync on every replica. A healthy snapshot cannot confirm worker liveness.

Example of a sanitised idle report, formatted for reading. The silent command
emits a single JSON line. Times are UTC and numeric ages are whole seconds.

```json
{
  "schemaVersion":1,"timestamp":"2026-12-22T12:00:00.000Z","status":"healthy","reasons":[],
  "capabilities":{"uploads":true,"delivery":true},
  "worker":{"activity":"unknown","reason":"no_active_lease"},
  "database":{"status":"healthy","reasons":[]},
  "queue":{"status":"healthy","reasons":[],"counts":{
    "outstanding":0,"reserved":0,"uploading":0,"ready":0,"queued":0,"eligible":0,
    "scanning":0,"oldestSeconds":null,"warning":0,"critical":0,"retrying":0,
    "recentProcessingFailures":0,"recentRetryExhaustions":0,"recentFinalLeaseExpiries":0,
    "recentProcessingDeadlineFailures":0,"lastProcessingFailureAt":null,"failureWindowSeconds":900,
    "repeated":0,"exhausted":0,"expiredLeases":0,"staleLeases":0,"approachingExpiry":0,
    "overdue":0,"expiredUnapproved":0,"expired":0,"reclaimable":0,"cleanupDue":0,"cleanupLate":0
  }},
  "quarantine":{"status":"healthy","reasons":[]},
  "published":{"status":"healthy","reasons":[]},
  "scanner":{"status":"healthy","reasons":[],"available":true,"ready":true,"signatureAgeSeconds":3600}
}
```

Schema version identifies the document format, timestamp marks completion,
capabilities are effective flags, and top-level reasons prefix component codes
with their source. Database health requires the aggregate to succeed. Quarantine
and published report independent bucket probes. Disabled probes use
`not_required`. A failed database check can leave cleanup needs unknown.
`configuration`, `unavailable` and `timeout` identify local settings failures,
failed dependency operations and missed probe deadlines. Scanner available
means a response was received. Readiness requires validated fresh definitions.
Age is null when unverified and may be slightly negative with clock skew.
`signatures_aging` warns before `stale`. Invalid replies fail readiness.
Worker activity `lease_observed` means an unexpired scan was visible. It cannot
prove the process still exists. Unknown activity alone has no exit penalty.

Counts overlap. Use successive snapshots to assess progress. A single scan
cannot measure throughput or give a last successful heartbeat.

| Queue field | What it measures |
| --- | --- |
| outstanding | All uncleaned rows with no message association |
| reserved, uploading, ready | Live reservations waiting for bytes, receiving bytes or approved awaiting send |
| queued | Unexpired queued rows including backoff |
| eligible | Queued or scanning with due time reached, attempts below three and time remaining |
| scanning | Scans inside both the lease and reservation windows |
| oldestSeconds | Age from receipt of the oldest eligible job, null when none |
| warning, critical | Eligible counts crossing the respective age threshold, critical also counted in warning |
| retrying, repeated | Queued backoff after a claim, and live work with a service failure and at least two claims |
| exhausted | Abandoned final scans or uncleaned final service rejections in the window, including legacy rejections without a timestamp |
| recentProcessingFailures | Total terminal outcomes first recorded inside the window, including cleaned rows |
| recentRetryExhaustions | Final service errors committed by the current lease holder |
| recentFinalLeaseExpiries | Abandoned third scan leases retired by cleanup |
| recentProcessingDeadlineFailures | Other queued or scanning jobs retired past expiry |
| lastProcessingFailureAt | Latest actual occurrence among recent outcomes, UTC, null when none |
| failureWindowSeconds | Effective observation interval |
| expiredLeases, staleLeases | Scanning past due, and the subset beyond recovery grace, including overdue jobs |
| approachingExpiry, overdue | Processing inside the expiry warning window, and queued or scanning at or past deadline |
| expiredUnapproved | Retired, unapproved receipts past deadline, including cancellations. This count alone does not trigger an alarm |
| expired | Explicitly expired or past deadline, including terminal rows awaiting cleanup |
| reclaimable | Terminal, past deadline or abandoned final scan, including the deletion grace period |
| cleanupDue | Expired or rejected with both expiry and due over five minutes ago |
| cleanupLate | Due for deletion over one extra minute or past deadline over a minute without retirement |

The queue excludes all published and withdrawn evidence and cleaned rows via
the existing chat_attachment_expiry partial index. Statement time is consistent
and no row locks are requested. The integration fixture clones the indexes and
uses EXPLAIN ANALYZE with buffers. With 20,000 retained rows and 10 live rows
plus 10,004 cleaned failures, the local plan scanned 10 live entries and two
recent failures using separate indexes in 0.137–0.139 ms with five local buffer hits.
Production latency depends on load, window volume, cleanup and cache state.

## Processing failures after retirement (TS-CHAT-029A)

Status schema 1 adds fields to `queue.counts`. Readers should ignore additional
keys and use `recentProcessingFailures` as the total. Never add it to the
live counters. The three recent categories are mutually exclusive.

* `queue.retry_exhausted` identifies a third service failure. A recovered
  retry, user cancellation, invalid document or antivirus rejection adds none.
* `queue.final_lease_expired` identifies a retired third lease. It takes
  precedence if both the lease and processing deadline have elapsed. Before
  retirement the abandoned lease raises `queue.retry_exhausted`.
* `queue.processing_deadline_exceeded` identifies any other processing job
  retired after its deadline. The live alert is `queue.deadline_exceeded`.
  Expired unused reservations and unsent approvals do not count.

The worker sets one code in its existing lease-checked or row-locked update.
The trigger saves the original lease deadline, processing deadline or final
service rejection time as `failureOccurredAt`, and database time at first
recording as `failureRecordedAt`. Rollback discards both. Lease changes,
restarts, successful jobs, repeated cleanup and object deletion cannot extend
or erase that record. The quota reason remains separate. No staged bytes or
additional identity data are retained. Three fields live with the existing
record, with one partial index entry per failed row. No event table or pruning
job is needed. Migration 048 leaves old records unclassified. Confirmed
uncleaned service rejections retain the old live signal. Previously retired
rows cannot be reconstructed reliably.

Schedule every minute, preferably at least three checks per window. Capture
missed runs independently. A failure stays recent while `failureRecordedAt`
is strictly later than statement time minus `CHAT_ATTACHMENT_FAILURE_WINDOW_SECONDS`.
The default is 900 seconds (15 minutes). Late discovery still gets the full
window. Changing the interval re-evaluates the window against the original
timestamps. Every new failure has its own window. Any recent failure means
unhealthy and exit 1 even with both flags off. History alone does not require
storage or scanner probes. At equality that failure stops contributing.
Normal checks resume automatically, without acknowledgement.

Sanitised example with both capabilities off, assuming no other alerts.
These are selected fields from successive CLI snapshots.

| UTC | Event | Snapshot | Exit |
| --- | --- | --- | ---: |
| 12:00:00 | Third lease expires | `{"status":"unhealthy","reasons":["queue.retry_exhausted","queue.processing_paused"]}` | 1 |
| 12:00:20 | Cleanup retires the lease | `{"recentFinalLeaseExpiries":1,"lastProcessingFailureAt":"2026-12-22T12:00:00.000Z"}` | 1 |
| 12:07:00 | Objects removed, independent check | `{"status":"unhealthy","reasons":["queue.final_lease_expired"]}` | 1 |
| 12:15:20 | Recording reaches 900 seconds | `{"status":"disabled","reasons":[]}` | 0 |

For a recent failure with no queue, check worker restarts, scanner and storage
transitions around the occurrence. Compare repeated CLI results and investigate
new failures or continuing live alarms. Do not clear records or disable safety
checks. A quiet queue can recover before the alert window ends.

## Recovery procedures

1. **Checking file persists.** Compare queued, eligible, retrying and scanning
   over two snapshots. Check worker logs, effective flags and per-dependency
   reasons. Preserve the draft. Avoid repeated uploads. A user can reselect
   a file if the reservation expires after recovery.
2. **Scanner unavailable.** Check private DNS, port, clamd memory, startup
   and timeouts from the worker network. Restore clamd, verify health and
   run an isolated clean and EICAR test. Never approve manually.
3. **Definitions aging.** Check the updater, volume space, clock, reload logs
   and download limits. Repair updates, confirm signature age falls and
   repeat readiness. Keep uploads suspended if freshness cannot be verified.
4. **Storage unavailable.** Identify the affected bucket, check private endpoint,
   region, credentials, policies, provider state and capacity. Verify both
   probes after repair. Test writes separately on staging with synthetic files.
   Never make a bucket public.
5. **Worker stopped or stalled.** Check the process, role, DB connectivity and
   service logs. Restore a supervised `npm run chat:attachments:worker`.
   Allow four-minute leases to recover. Confirm eligible age and stale leases
   fall. Do not clear leases by hand. Investigate repeated failures before
   exhausting the three attempts.
6. **Queue approaching expiry.** Escalate to the on-call owner. Check service
   capacity and scan times, restore failed dependencies, then add workers
   within database and scanner limits if authorised. Pause intake if needed.
   Never extend expiry or replay expired approvals.
7. **Cleanup backlog rising.** Check cleanup failure events, worker cadence and
   delete permissions for both buckets. The worker sweeps roughly once per
   minute and can delete ten families per sweep. Inspect
   `npm run chat:attachments:worker -- report` separately for byte totals.
   After permission repair, an authorised operator can invoke the **mutating**
   `npm run chat:attachments:worker -- cleanup`. Verify falling counts.
   Preserve associated evidence and avoid blanket bucket lifecycle deletion.
8. **Suspend uploads.** Set CHAT_ATTACHMENTS_ENABLED=false and explicitly keep
   CHAT_ATTACHMENT_DELIVERY_ENABLED=true for existing safe downloads unless
   the incident requires a delivery stop too. Roll settings through all
   replicas. Processing also pauses. Keep cleanup and status checks running.
   Record outstanding work and warn support of possible expiry.
9. **Restore uploads.** With release approval, verify worker, database grants,
   bucket checks, scanner health and staging canaries. Enable delivery before
   uploads. Confirm flags, observe a successful scan and a falling queue,
   and revert if service faults recur.
10. **Check existing publications.** With authorised synthetic accounts verify
    a clean download through the normal authenticated route, byte integrity,
    immediate withdrawal denial and continuing moderation controls. Check
    evidence retention via the restricted workflow. Escalate suspected
    disclosure or integrity loss immediately, disable delivery and preserve
    evidence. Keep identifiers and raw errors out of operational logs.

## Reproduce locally

Run `npm run chat:test:attachments` for focused tests. With local Docker,
Node 24 and Chromium, run `npm run chat:test:attachments:ci -- --with-db`.
This provisions disposable PostGIS, MinIO and ClamAV with generated secrets,
exercises the real silent status CLI on healthy, paused and timed-out services,
runs the database plan fixture, builds both services and checks Chromium
before removing the project. The attachment-security job runs the real probes
and browser. The database-and-smoke job runs the database cases. Use
`npm run chat:test:attachments:db` alone only with a disposable loopback
CHAT_TEST_DATABASE_URL. No production secrets are needed.
