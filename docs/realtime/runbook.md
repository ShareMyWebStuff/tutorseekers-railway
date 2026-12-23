# Messaging and notification runbook

Start with the [architecture](architecture.md), [deployment/readiness guide](production-readiness.md) and [measured results](performance-results.md). The procedures below are for an authorised operator. Performance fixtures and destructive reset commands must never target customer, ordinary development or live Railway data.

## First triage

| Signal | Meaning and next step |
| --- | --- |
| Web `/api/health/live` 200 | The web HTTP process is alive; no database or authentication-policy claim |
| Web `/api/health/ready` 503 | One coalesced existing-pool `SELECT 1` failed or exceeded the one-second HTTP bound; inspect pool/database state, then verify application policy separately |
| Realtime `/health` 200 | The HTTP process is alive; it does not certify PostgreSQL, listener, worker or message delivery |
| `/ready` 503 | Inspect shutdown state, database availability/schema/grants and listener subscription/retry state |
| `/push/ready` or `/email/ready` 503 | Check whether the optional lane is deliberately disabled, misconfigured, paused or unavailable; ordinary messaging can remain healthy |
| `realtime_runtime_snapshot` | Private fixed-field process, pool, socket, subscription, dispatcher, activity and worker aggregates |
| `web_request_metrics`, `web_database_metrics`, `web_process_metrics` | Explicitly enabled private 30-second request/status, query/acquisition/pool and process aggregates; default web collection is off |
| `listener_*`, `notification_*` warnings | Distinguish database reconnects, malformed signals, failed handlers and bounded dispatcher saturation |
| `*_processing_cycle`, `*_queue_snapshot` | Determine claims, acceptances/captures, retries, cancellation, deferral, finite failure and pending-age progress |
| `slow_consumer_disconnected` | Only the affected connection exceeded packet/byte admission or had an unsupported SDK buffer shape; inspect the aggregate category and reconnect trend |

[Group chat staging](../chat-release-readiness.md#chat-r73f--p2--pending-staging) can enable `OPERATIONAL_METRICS_ENABLED=true` separately on realtime. Existing snapshots then include `network_roomSubscriptions` (all current views including pending) and `network_joinedRoomSubscriptions` (joined subset). Compare with `network_transports` and `network_sockets` in an isolated cohort. `presence_subscriptions` counts a different feature. Missing fields mean unavailable, never zero. No counter proves access or captures every transient handover.

Configured Railway checks continue after activation unless Serverless is enabled. Review effective restarts. Maintain independent ongoing probes with an owner and escalation route. [Railway healthchecks](https://docs.railway.com/deployments/healthchecks)

Inspect only aggregate categories, counts, durations, categorical response status and bounded terminal metadata. Never attach raw request bodies, cookies, tickets, SQL parameters, addresses, message text, push credentials, provider errors or webhook payloads to an incident. Use fixed route/operation categories rather than individual resource identifiers as metric labels.

For local load evidence, inspect `resources.applicationTelemetry` availability and retention counters instead of assuming enabled instrumentation was collected. The completed small-profile `candidate/100-v1` run retained eight validated records (two per supported event), no retention drops, 100 steady users/60 seconds/600 verified commits, zero discrepancies and clean runtime/resource verification. Ordinary unrecognised console lines are discarded, not retained as raw logs. An absent replica or a baseline without those events reports `not-available`; that is not a zero measurement or proof that optional workers ran. See [results](performance-results.md) for the workload ledger.

## Messages not arriving

1. Establish whether the normal authenticated HTTP submission committed or returned an idempotent persisted result. A missing socket event is not proof that the write failed. Do not create another submission UUID for the same unresolved send.
2. Verify the recipient's current account, membership, safeguarding arrangement and block/status permissions. Historical read access does not imply current communication permission.
3. Check realtime readiness, subscribed listener state, received/processed signals, handler failures and saturation. A database/listener outage should not require abandoning HTTP messaging. No message body should appear in the notification payload or logs.
4. Confirm that the browser has the correct build-time realtime origin, exact allowed web Origin, current session and a fresh ticket. Check whether other tabs/devices for that same account converge rather than testing an unrelated account.
5. Allow the existing authenticated recovery path to reconcile committed state. Visible/online silent-loss integrity checks run every 60–90 seconds; manual refresh uses current views. A browser that is hidden/offline cannot be assumed to meet foreground delivery latency.
6. For a multi-instance experiment, identify the connected instance and local listener path. Durable signals and process-local typing/presence have different distribution boundaries; a direct-origin test does not verify load-balancer affinity.

Product Delivered requires body-application evidence; Read requires the separate current disclosure policy. Socket emit attempts, push success and email acceptance cannot repair or manufacture either state.

## Unread counters disagree

Compare the account's own authoritative unread API with the rendered badge and current private read cursor using approved diagnostic access. The visible badge caps at `99+`; its accessible name retains the actual total. Unknown state is not zero. Counters can increase or decrease and are never reconstructed by adding/subtracting socket events.

Check account/session fences, stale or rejected HTTP responses, expected current read position, active All/Unread projection and last successful reconciliation. A public read-sharing preference does not change the private unread cursor. Reading on another authorised device should invalidate that user's own total; it must not disclose the cursor to unrelated members. Reproduce discrepancies with synthetic accounts and retain identifiers only inside the isolated evidence boundary.

## Connections fail or repeatedly reconnect

Check the exact public HTTPS origin baked into web, realtime `REALTIME_ALLOWED_ORIGINS`, injected service `PORT`, current cookie session and ticket endpoint status. Missing/expired/consumed tickets require a fresh issuance; never retry a stored ticket or put it in a URL. A 429 must honor Retry-After. Confirm the web and realtime domains do not accidentally share authentication cookies; realtime does not use them as authority.

A temporary database outage can disconnect tracked sockets on the next authoritative session-validation sweep. A listener-only outage instead affects readiness and activity delivery while healthy session validation remains available. Inspect pool occupancy and acquire/query latency before increasing retries or pool size. Multiple polling replicas require supported affinity/routing; do not assume a WebSocket adapter solves HTTP polling.

For `slow_consumer_disconnected`, inspect packet/byte versus `unavailable` category, aggregate counter growth, event-loop delay and the affected workload. The default admission boundary is 256 queued packets/1 MiB estimated buffered bytes, including the next write. The retired client uses fresh-ticket recovery; fast peers must remain connected. An `unavailable` shape after a dependency upgrade requires compatibility investigation. Do not disable admission bounds or raise them without a measured memory and recovery budget. Controlled stalled-buffer tests are not certification of every real TCP/proxy condition.

## Presence, typing or receipts look wrong

Presence sharing is explicit, defaults off and requires current eligible-adult authority. Recent genuine activity is Online; five minutes idle or 30 seconds continuously hidden becomes Away. Final connection loss has a 15-second grace, while confirmed withdrawal/revocation is immediate. Other valid devices can preserve activity. There is no last-seen/activity-history database to repair.

Typing is ephemeral and expires independently after lost stop signals. Rendering or restoring a draft must not publish fresh typing. Neither activity feature enters durable message recovery. Check source/subscription/relationship counts, lookup backlog and listener health. Both managers are process-local; multiple replicas may explain incomplete aggregation.

For receipts, confirm actual authorised body coverage and the current policy/consent generations. Public reads default off and do not expose supervised conversations. Current privacy withdrawal retires old disclosure evidence; enabling later must not reveal historical reads. A recipient being Online, an acknowledged socket packet, or an accepted notification cannot justify changing a receipt.

## Browser notifications are delayed

Check account consent, current eligible recipient permissions, a valid registration, private unread state and optional lane configuration. Browser permission is separate from saved account consent. Review bounded claim/lease state, provider retry/configuration categories, encryption-key compatibility, expired registrations and current readiness.

Provider acceptance is distinct from service-worker handling, OS presentation and a person's action. Browser shutdown, OS power policy and installed-app requirements can prevent display. Never replay customer pushes during diagnosis. Use the [push operational guide](../browser-push-notifications.md) and controlled receiver for automated checks; external designated-device verification requires separate authorisation.

## Email notifications are delayed

Check the feature flag, eligible-adult consent, already verified current address, trusted application URL and production Resend configuration. This feature does not introduce a verification-email workflow. No historical unread work is backfilled on enablement or re-enrolment.

The default delay is 15 minutes from the oldest still-eligible unread source. The 60-minute minimum interval and three-per-rolling-day quota include conservative unknown-acceptance reservations; additional waiting can be deliberate. Check frequency deferral, current permission/read cancellation, provider Retry-After and configuration pause before declaring a worker stuck. Reading another device or withdrawing consent can legitimately suppress submission.

Inspect only the [bounded terminal metadata queries](../message-email-notifications.md#monitoring-and-terminal-inspection). A local capture is not SENT or real success. Do not change a batch UUID/request/address binding to retry an uncertain send. Client timeout does not recall provider work, and automatic attempts stop within the provider's idempotency window. Confirm signed webhook persistence/correlation rather than trusting event recipient fields.

Permanent bounce/complaint suppression is address-HMAC based and does not expire automatically. Preserve `EMAIL_NOTIFICATION_ADDRESS_HASH_KEY`; blind rotation can bypass old suppression. Use the [provider, domain, tracking and rotation guide](../message-email-notifications.md) for controlled operator actions. Never temporarily accept unsigned webhooks.

## Queues grow or workers fail

Distinguish deliberately future-due/frequency-deferred work from eligible backlog. Review current claims, finite retries, terminal failures, pause state, lease age and progress across several cycles. Default sweeps run every five seconds. Push defaults to cycle 20/concurrency four; email to cycle 50/concurrency two, with two database connections per lane.

The queue units differ: push counts registration/mailbox jobs, while email counts recipient coordinators with outstanding scheduling state, rather than individual source messages. Compare like-for-like counters and interpret capped values as lower bounds where indicated. The runtime snapshot's pool occupancy refers to the shared authentication/messaging pool; the two worker pools have separate configured caps.

For a local reference, `notifications-1000-v2` drained all canonical queues for 1,000 recipients/1,005 source sends with controlled providers. Its default rate was 1,957 logical batches/67.930714 seconds (28.80877/s); total processing included deliberate held work and a ten-second timeout. Push physical requests and email logical acceptance are separate units. The large run's held-query observation preceded the final query fence. The corrected post-query-await fence passed independently on fresh `worker-fence-small-v3`, with zero idle-in-transaction observations and empty queues. Do not describe this as an external delivery test or a long worker soak.

The separate five-minute soak intentionally kept workers disabled: 61 passive samples saw pending email source intents rise from zero to 609 without sampling errors. No drain was attempted. That differs from the controlled worker-drain exercises and cannot establish either worker throughput or permanently abandoned work.

Failed message-load objectives can coexist with successful controlled queue recovery. Burst sampling saw 4,214 baseline raw rows rise to 5,135 across 14 samples; recovery drained 187 logical batches in 22.248 seconds to zero and restored 176 actor settings. The hot-recipient case rose from zero to 1,143 raw rows across 60 samples, then drained 101 logical batches in 3.037 seconds to zero and restored the recipient's preferences. These raw-row peaks, logical batch counts and controlled scheduling/provider times are different units; neither drainage result makes the failed traffic objective pass.

A provider outage must not consume the authentication pool or hold a transaction over the network. Process restart recovers expired leases under the same immutable work identity. An unexpired active lease is not abandoned merely because another sweep ran. Configuration failures should pause the lane without deleting valid registrations or resetting preferences. Repeated expired leases, growing eligible age without progress or failures beyond the observed recovery budget warrant investigation.

Do not delete/reinsert jobs, reset consent or globally unsuppress addresses to clear an alert. Preserve failure evidence and reconcile unknown acceptances before any authorised intervention. Keep normal messaging and optional lane readiness distinct.

## Database connection exhaustion or slow queries

Recalculate the [connection budget](production-readiness.md#database-connection-budget), counting every Node process, direct listener, enabled worker pool, rolling overlap, migration and operator connection. A hundred thousand accounts do not allocate a hundred thousand pool slots. An external pooler does not eliminate its own backend budget or make transaction pooling suitable for LISTEN.

Use private pool total/idle/waiting, bounded acquisition/query telemetry and actual isolated EXPLAIN plans. Persistent waiting can mean a slow/blocked query, exhausted server slots, oversized concurrency or another service. Increasing every pool can worsen contention and memory. Prefer the evidenced fix and repeat the same workload. Production lock/query inspection requires authorised access and sanitized output; this ticket's load tools must remain isolated.

The measured 99-sender/one-recipient case is an open **P1** contention limit: up to nine lock waiters, 83–89 waiting web-pool acquisitions, 1,312.37 ms maximum acquisition wait and 5,119 ms send p95, despite complete correctness checks. Capture the exact blocking chain before changing a critical section. The samples do not identify which historical transaction owned the blocker; preserve account, permission, commit-order and recipient locks rather than attributing the delay to an unproven query or increasing every pool.

## Application memory or event-loop delay rises

Compare RSS, used/total heap, external memory, CPU, event-loop sample count/p50/p95/p99/max, active sockets, subscriptions/relationships, dispatcher backlog and worker in-flight counts over equivalent workload phases. Account for warm-up, GC, database cache, request concurrency and connection ramp-down. One noisy sample or post-GC heap delta does not establish a leak or a safe peak RSS.

Verify resources return toward baseline after disconnect/ramp-down. Existing maps/expiry queues must remove retired owners; telemetry itself stores fixed counters/histograms rather than per-account histories. A zero event-loop sample count means no sampled interval, not proven zero delay. Check `collectionFailures`/`loggingFailures` if snapshots become incomplete; raw diagnostic exceptions are deliberately not logged.

For the isolated performance controller, inspect its own RSS and the aggregate controller-plus-child ceiling as well as individual application RSS. Missing child samples abort after ten seconds; watchdog cleanup is independent of a slow SQL sample. Optional Docker telemetry inspects only an explicitly identified TS-RT-014 container with the matching loopback database binding and a configured memory cap. An `unavailable` state is missing database-memory evidence, not a zero-memory measurement. Never use the performance controller to inspect or stop unrelated services.

Compare the database's configured CPU quota with observed CPU and memory before attributing latency changes to application code. The matched 500-user/25-offered-messages/s/120-second exercise improved from 17.19653 completed messages/s and 4,632 ms send p95 at two CPUs to 24.99027/s and 174 ms at eight CPUs, with the same build and 512 MiB database limit. The latter verified 3,000 commits with zero shed offers/discrepancies and passed latency checks, but its strict 25/s throughput check still failed. Preserve both results. The separate 1,000-idle-connection/60-second pass does not certify message-load latency.

The original `target-1000-v1` held 1,000 users for 900 seconds but failed the main p95 latency objectives and shed 1,485 of 45,000 offers. Final verification hit the controller-memory ceiling at 574,083,072 bytes against 512 MiB, cancelling 896 unread checks. Its 43,515 successful sends had matching persisted rows, but combined correctness remains **NOT VERIFIED** and completed throughput is unset. Clean application shutdown/runtime hashes do not make that a passing capacity result. The separate 1,000-account unread postcheck passed; retain both artifacts without rewriting the original failure. Completed burst and hot-recipient runs also failed capacity/latency with complete correctness checks.

The completed 100-user/300-second soak verified 3,000 exact commits, all 86 unread checks and every latency gate without errors or resource abort. Its strict throughput result nevertheless remains **FAIL** at 9.999692589/s below 10/s, including 9.2284 ms tail drainage; 10/s in-window does not replace that denominator. Runtime/cleanup passed. Process-wide peak memory and a five-minute observation cannot establish long-term leak freedom. Full-hour/long worker soaks and the 100,000-user dataset remain unverified.

The passing desktop/narrow `browser-v3` exercise checked eight older pages, at most 300 DOM rows, ordering/deduplication, live insertion, programmatic focus/one keystroke and horizontal overflow. It did not measure Tab navigation, screen-reader behavior, focus/caret continuity or scroll anchoring. A passing bounded browser workflow must not close the existing caret issue or imply full frontend accessibility validation.

## Deployments, shutdown and recovery

Use `/ready` for essential realtime deployment readiness and `/health` for process liveness. On SIGTERM/SIGINT, realtime stops admission, claims, timers and subscriptions and closes transports/listener/pools under its global five-second deadline. `shutdown_timeout`/`forced_cleanup_failed` requires investigation even if the platform ultimately kills the process. Retain enough Railway drain time and verify actual signal forwarding in authorised staging.

Local functional references passed selective instance stop/reconnect/restart with exact durable recovery, and shared-session sign-out while preserving a separate session. The first controlled database interruption was blocked by Docker context access and remains retained. The authorised retry confirmed a 1,485.34 ms owned-container pause, liveness200/readiness503, verified restoration/helper exit and post-recovery message/idempotency/body/event/unread consistency. This is bounded local recovery evidence, not a production backup/restore or full multi-replica activity certification.

Before restoring a database or rolling back incompatible notification code, turn optional lanes off. Restore only into an approved isolated destination first; verify schema, grants, representative consistency and required stable keys. A restored acceptance ledger can be older than provider reality. Reconcile consent/suppression/unknown sends before enabling delivery; never replay historical email with a new idempotency identity.

Keep additive schema, consent generations, receipts and recovery records during binary rollback. Do not run `db:reset`, rewrite applied migrations or drop ordinary data. Follow the [backup/rollback procedure](production-readiness.md#backup-restore-and-rollback), and check the documented **1 January 2027** legacy Railway configuration cutoff before relying on the reference JSON for another deployment.

## Known intermittent draft-caret observation

TS-RT-013 retained one full-live failure where the unrelated authorised guardian draft kept its exact body and keyboard focus but caret changed from `7..22` to the 61-character body end. Both the child and enclosing parent failed (52/54 native records passed). Three passive exact-scenario observations and a later unchanged complete live run passed; no source/assertion/timing correction or confirmed cause followed. The failed artifacts remain separate from final success evidence.

If it recurs, preserve the original assertion and failing run. Capture a bounded sanitized timeline of fixture selection, request phases, value lengths, DOM identity, read-only/pending transitions and capture/restore operations. Do not refill/reselect the editor, poll until the caret happens to match, add arbitrary waits or label an unchanged retry a fix. Track continuity separately from confirmed body/access/privacy state. See the [013 limitations](../ts-rt-013-handover.md#limitations-and-configuration-still-required).
