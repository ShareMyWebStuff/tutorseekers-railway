# Messaging and notification architecture

This describes the implemented application, including TS-RT-001–013 and the bounded operational additions in TS-RT-014. [Performance results](performance-results.md) distinguish measured load from estimates; a registered account is not a connected browser. The existing [realtime guide](../realtime.md), [messaging model](../messaging.md), [push guide](../browser-push-notifications.md) and [email guide](../message-email-notifications.md) remain the detailed contract references.

## Processes and authority

| Component | Responsibility | Durable authority |
| --- | --- | --- |
| Next.js application | Better Auth, protected messaging HTTP APIs, preferences, ticket issuance, receipt proofs and verified email webhooks | Current PostgreSQL records and trusted server actors |
| Browser providers | One authenticated Socket.IO connection per tab, shared unread/presence state, bounded HTTP reconciliation, account suspension and cleanup | None; socket signals request current authorised state |
| Persistent realtime process | Authentication, protected local user/session rooms, session validation, one PostgreSQL listener, bounded dispatch, typing, presence and optional notification processors | Reads current metadata; does not own message content or client authentication cookies |
| PostgreSQL/PostGIS | Users/sessions, membership, safeguarding, ordered messages, private read cursors, consent generations, exact receipts, recovery journal and notification work | Source of truth |
| Push/email processor lanes | Claim durable work, recheck current authority, perform bounded provider calls outside transactions, finish matching leases | Persisted jobs/batches and provider acceptance evidence |
| Provider/OS/email client | Transport and presentation outside the application | Acceptance does not establish inbox placement, attention, message Delivered or Read |

The repository uses Node.js 24, Next.js 16.5.1, Better Auth 1.7.30, Socket.IO/client 4.8.4 and pg 8.23.1 at the TS-RT-014 baseline. The two application processes share the root package but build and start independently. Realtime imports neither Next.js nor Better Auth, and needs no web authentication/OAuth secret. Notification workers are lanes in that process, with separate pools; they are not additional Railway services.

```mermaid
flowchart LR
    B[Authenticated browser tab] -->|cookie and current identity fence| W[Next.js HTTP APIs]
    W -->|authorised transaction| D[(PostgreSQL)]
    D --> M[Messages and private read state]
    D --> J[Content-free recipient recovery journal]
    D --> Q[Push jobs and email batches]
    D -->|committed minimal NOTIFY| L[One listener per realtime process]
    B -->|fresh single-use ticket| R[Socket.IO authentication and local rooms]
    L --> X[Bounded dispatcher and current policy lookup]
    X --> R
    R -->|minimal scoped invalidations| B
    B -->|bounded authorised views and recovery| W
    Q --> P[Independent leased processor lanes]
    P -->|final authority then external call| E[Push provider or Resend]
    E -->|signed bounce or complaint| W
    R --> O[Private aggregate operational logs]
    P --> O
```

## Message, read and receipt lifecycle

1. The existing HTTP service resolves a current Better Auth session into an opaque trusted actor. Browser-supplied identity, role, participant or eligibility values do not establish authority.
2. A message transaction checks the canonical communication arrangement, serialises ordering, enforces logical submission idempotency and inserts the message. It appends content-free recipient recovery changes, creates only eligible new notification intents, and publishes minimal PostgreSQL signals in the same transaction. Rollback leaves none of that committed work. An idempotent return does not enqueue another notification.
3. After commit, each listening realtime process validates the event and resolves current authorised recipients with bounded metadata queries. Its local protected connections receive identifiers/invalidation categories, never message bodies or subjects.
4. The browser coalesces signals into authenticated conversation summaries, cursor history pages and its own unread aggregate. Ordering and duplicate suppression use persisted identifiers/sequences. HTTP messaging continues during realtime outages.
5. Applying a permitted content page supplies session/generation-bound receipt evidence. Exact acknowledged coverage can establish product Delivered. Current foreground reading advances the private cursor; optional adult direct-conversation read sharing is separately authorised and defaults off. Presence, typing, socket delivery and provider acceptance establish neither state.

Membership, blocks, bans, account restrictions and guardian supervision remain authoritative. Historical READ access can survive a reply restriction; SEND, typing, public presence/receipts and notification eligibility use their required current communication policy. Supervised participants never gain adult public-read disclosure. Message bodies and participants remain immutable under the current product; there is no mute, withdrawal or deletion API to assume in a load scenario.

## Authentication and connection ownership

The web ticket endpoint validates the current cookie session and exact trusted Origin, applies a PostgreSQL-backed issuance allowance, and returns one short-lived random ticket. Only its hash is stored. Realtime atomically consumes it and authenticates before preparing server-generated `user:` and `session:` rooms. Clients cannot choose rooms or claim an identity.

Every connection attempt obtains a new ticket, including recovery after an explicit server disconnect or forced transport close. The browser performs current session confirmation and clears obsolete account state. Multiple tabs may share a session, but each owns its socket; independent sessions remain independently revocable.

One shared session scheduler deduplicates session IDs into batches of at most 100. An indexed expiry heap and shared timers replace per-socket database polling. Known verified expiry is never extended by a pending lookup. Failed authoritative validation disconnects tracked sockets; listener-only interruption instead makes realtime readiness fail while ordinary session validation remains available. See [session monitoring](../realtime.md#session-monitoring-revocation-and-outages) for the bounded fallback interval and conservative revocation budget.

## Event distribution and recovery

PostgreSQL `LISTEN/NOTIFY` is a transient hint, not a replay queue. One dedicated direct/session-preserving connection per realtime process subscribes to the shared channel, probes liveness, reconnects with bounded backoff/jitter and reconciles current connected state after resubscription. It must not use transaction-pooled sessions.

The dispatcher defaults to four active operations and at most 1,000 waiting distinct targets. It coalesces compatible waiting changes, preserves trailing work and prioritises privacy/session changes. Saturation requests authoritative reconciliation rather than storing an unbounded backlog.

The durable recipient journal has commit-ordered recovery positions and content-free scopes. The browser captures a boundary before initial snapshots, applies bounded pages through current permission checks and performs a visible/online integrity check every 60–90 seconds. Old history is not blindly replayed. Large inbox/history windows, draft-bearing IDs and receipt projections remain bounded. Reconnects do not automatically resend draft messages.

Typing and presence remain ephemeral. They use the existing socket, fixed input contracts, bounded permission queues and shared expiry structures. They do not write activity history, alter unread state or enter the durable journal. Presence sharing requires explicit eligible-adult consent; read sharing and browser/email consent remain independent.

## Notification processing

Push and email use separate two-connection pools and periodic five-second sweeps in the existing realtime process. Defaults are push concurrency four/cycle 20 and email concurrency two/cycle 50. Lease claims use PostgreSQL coordination; no provider request runs inside a database transaction. Current consent, generation, unread state and complete eligibility are checked again before submission.

Push uses encrypted stored registrations, maintained-library encryption/VAPID, finite retries and bounded job lifetimes. Email consolidates up to 500 source intents per recipient, waits 15 minutes from the oldest still-eligible source, and defaults to a 60-minute interval/three notifications per rolling day. Immutable batch keys, destination/request HMACs, finite attempts and conservative uncertain-acceptance reservations limit duplicates. Automatic email retries stop within 23 hours of the first prepared attempt, before the provider's documented 24-hour key lifetime.

Only verified permanent bounces/complaints suppress the persisted address binding. Early webhooks and acceptance completion correlate using opaque provider IDs and transaction locks; event recipient fields are not authority. Address changes and consent withdrawal cancel old work. Log/capture is a dry run and is unavailable as real production email success. External delivery and restored-ledger ambiguity remain operational boundaries.

## Bounded outbound delivery and observability

TS-RT-014 checks each application write before adding it to a local connection. The default admission watermarks are **256 Engine.IO queued packets** and **1 MiB of conservatively estimated queued/in-flight bytes**, including the proposed packet, WebSocket `bufferedAmount` or polling response `writableLength`. User/session delivery, connection-owned presence and system-ping acknowledgements use the same boundary. An over-limit socket is removed through existing room/session/typing/presence cleanup and its owned transport is forcibly retired; fast peers continue. No successful delivery is inferred for a rejected write. Durable messaging state is recovered after fresh-ticket reconnection; old typing/presence is not replayed.

The compatibility reader is isolated because the installed Engine.IO buffer and transport socket are runtime properties marked private in its TypeScript declarations. Unsupported shapes fail the affected connection closed and increment an aggregate diagnostic. Dependency upgrades require the transport compatibility tests. The limit bounds application admission, not kernel buffers, every library allocation or a claim of real-network capacity. Controlled stalled/draining transport tests are distinct from actual TCP backpressure testing.

The lifecycle-owned observer emits `realtime_runtime_snapshot` at startup and every 60 seconds. Fixed fields cover CPU, RSS/heap/external memory, event-loop samples/percentiles, network/session counts, shared realtime pool occupancy, listener/dispatcher work, typing/presence subscriptions, notification progress and slow-consumer categories. It reads existing in-memory getters only: no new database query, endpoint, broker or commercial dependency. There is one reporting schedule and one process-level native event-loop histogram, with no per-member telemetry timer. Shutdown cancels reporting and disables the histogram; diagnostic/logger failures are contained. Identifiers, SQL text/values, message content, addresses, credentials and raw provider errors are not metric labels. Activity `outgoing` counters describe attempts, not client acknowledgement; actual receipt/delivery measurements remain separate.

Web metrics require the explicit private `OPERATIONAL_METRICS_ENABLED=true` opt-in. Node instrumentation emits `web_request_metrics`, `web_database_metrics` and `web_process_metrics` every 30 seconds: fourteen fixed messaging operation labels and response classes, bounded SQL-kind/acquisition histograms, errors/slow-query/rollback counts, existing authentication-pool occupancy, CPU/RSS/heap and event-loop p95/p99. No request identifier or SQL/value is retained. Standard promise/callback queries are observed without rewriting custom cursor/submit lifecycles. Reporting stops at process exit and does not replace Next's signal handling. Instrumentation availability alone does not establish that a particular load report collected every metric.

Web `/api/health/live` is a constant no-store process response. `/api/health/ready` shares one existing-pool `SELECT 1`, caches its answer for one second and bounds each HTTP wait to one second, returning 503 when unavailable. Concurrent calls cannot accumulate physical probes after a timeout. This check establishes database reachability, not migrated application policies, successful authentication, optional worker/provider health or message delivery. Realtime readiness separately checks its required metadata/grants and subscribed listener.

Actual collection is recorded in `dist/performance/candidate/100-v1/result.json`: the small profile sustained 100 connected users for 60 seconds, committed and independently verified 600 messages, and recorded zero consistency discrepancies. Its eight aggregate records comprise two each of the three web events plus realtime startup/60-second snapshots. Runtime/source verification and graceful child/lease cleanup passed. Optional workers were disabled.

Subsequent medium-profile evidence includes 1,000 idle connections for 60 seconds at a two-CPU database limit, and 500 users/120 seconds with 3,000 verified commits and no shedding/discrepancies at eight CPUs. The latter passed latency checks but retained an overall throughput failure: 24.99027 committed messages/s against the strict 25/s lower bound. Changing database resources is distinct from a code speedup.

The completed `target-1000-v1` run held 1,000 connections throughout 900 seconds but **failed**: send/list/history/unread/socket-delivery/receipt p95 exceeded their objectives, and 1,485 of 45,000 offered sends were shed. There were 43,515 successful send responses with matching persisted rows and zero unexpected failures among 60,044 steady HTTP requests. Final verification exceeded the controller's 512 MiB RSS ceiling and cancelled 896 unread checks, leaving combined correctness **NOT VERIFIED** and completed throughput unset. Runtime provenance and child shutdown passed. A separate 1,000-account unread postcheck passed; it does not rewrite that failed target result.

The completed controlled worker exercise used 1,000 recipients/1,005 canonical source sends and drained all queues with fake providers. Its default drain measured 1,957 logical batches in 67.931 seconds (28.80877/s), separately from setup and external delivery. The large run's held-query transaction observation preceded the final post-query fence; the corrected fence was verified separately on a fresh small fixture with zero idle-in-transaction observations. Browser evidence covers Edge desktop/narrow viewports, eight older pages each, at most 300 rendered rows, unique ordered messages, live insertion, programmatic focus/one keystroke and no horizontal overflow. Tab navigation, screen-reader behavior, focus/caret continuity and scroll anchoring remain unmeasured by that workload.

Completed functional evidence includes two realtime instances with three uniquely persisted/received commits, restart/reconnect recovery and no outsider delivery; two independent authenticated sessions with three clients representing tabs, shared unread/read convergence and selective sign-out; and exact-listener plus controlled database-pause recovery. The first resilience run was blocked by Docker access in its restricted execution context and remains recorded. The authorised retry restored the owned database after a confirmed 1,485.34 ms pause, observed web live200/ready503 and verified post-recovery idempotency/body/event/unread behavior. Runtime provenance and graceful cleanup passed.

The completed burst and active-recipient exercises both failed capacity objectives despite complete persistence/privacy/unread checks. The 200-user burst offered 3,000 sends over 15 seconds but deferred 2,167 in its conservative generator, completing 833 at 48.50856/s; it did not submit 200 incoming requests/s. Ninety-nine authorised tutors feeding one adult recipient completed 1,044 of 1,200 offers at 16.24087/s, with 156 shed and 5,119 ms send p95. Up to nine lock waiters and a queued web pool make hot-recipient contention an open **P1** limit; authority and ordering locks were not weakened.

The completed five-minute soak held 100 users for 300 seconds and verified all 3,000 commits, 86 unread comparisons and latency objectives without shedding or errors. Overall status remains **FAIL**: 9.999692589 completed messages/s, including 9.2284 ms tail drainage, is below the strict 10/s bound despite 10/s in-window. With workers disabled, pending email source intents grew from zero to 609; drainage was not tested. A full-hour soak, long-term leak behavior, the 100,000-user LARGE dataset and full target qualification remain unverified. See [results](performance-results.md) for the exact artifacts and limits.

## TS-RT-001–013 evidence matrix

These classifications concern the documented local functional scope. Historical counts are not added together or presented as TS-RT-014 load results. The current baseline and final verification belong to [performance results](performance-results.md).

| Ticket | Actual implementation | Classification and evidence boundary |
| --- | --- | --- |
| 001 | Standalone HTTP/Socket.IO process, configuration, liveness and bounded shutdown | **Implemented and verified locally:** `realtime-server`, `realtime-health` and `realtime-socket` tests. Live Railway deployment cannot be verified from source. |
| 002 | Short-lived single-use tickets, exact origins, current sessions and atomic redemption | **Implemented and verified:** `realtime-ticket`/`realtime-auth` units and real PostgreSQL authentication integration. |
| 003 | Trusted user/session rooms, targeted delivery, deduplicated session validation and indexed expiry | **Implemented and verified locally:** connection, session, expiry and delivery tests; [scheduler benchmark](../realtime-benchmark.md) is simulated, not socket capacity. |
| 004 | Persistent provider/hooks, one connection per tab, fresh tickets, account fences and transport fallback | **Implemented and verified locally:** client/provider/lifecycle tests and actual realtime browser workflows. |
| 005 | Transactional publisher, dedicated reconnecting listener, strict parser and bounded dispatcher | **Implemented and verified locally:** publisher/listener/dispatcher/handler tests and real PostgreSQL notifications. Durable recovery is supplied by 008. |
| 006 | Authoritative aggregate unread badge and cross-device invalidations | **Implemented and verified:** unread unit/SQL/browser tests and [006 handover](../ts-rt-006-handover.md). |
| 007, A–D | Live history/metadata, bounded reconciliation, retained-draft permission generations and browser stabilization | **Implemented but partially verified:** extensive current unit/PG/live coverage; an intermittent unrelated-draft caret failure remains unexplained in [013 evidence](../ts-rt-013-handover.md#limitations-and-configuration-still-required). A later unchanged full pass is not a proven fix. |
| 008 | Recipient recovery journal, private cursors, initial boundaries and silent-loss repair | **Implemented and verified locally:** recovery/SQL/browser checks and [008 handover](../ts-rt-008-handover.md). |
| 009 | Authorised ephemeral typing, multi-device aggregation, expiry and cleanup | **Implemented and verified for one process:** unit/React/PG/browser evidence in [009 handover](../ts-rt-009-handover.md); distributed aggregation is absent. |
| 010 | Explicit adult presence privacy, bounded subscriptions and activity aggregation | **Implemented and verified for one process:** privacy/manager/React/PG/browser evidence in [010 handover](../ts-rt-010-handover.md); distributed state is absent. |
| 011 | Exact body delivery proofs, private reading, optional public read sharing and receipt recovery | **Implemented and verified locally:** coverage/proof/PG/browser evidence in [011 handover](../ts-rt-011-handover.md). It does not prove human attention. |
| 012 | Durable browser-push jobs, consent, encrypted registrations and controlled provider transport | **Implemented but partially verified:** real encryption/VAPID/service-worker/browser contracts in [012 handover](../ts-rt-012-handover.md); external vendor transport, OS presentation and physical-device behavior remain unverified. |
| 013 | Durable generic unread-email batches, preferences, provider adapter and signed suppression webhooks | **Implemented but partially verified:** provider/template/signature/HTTP/PG/browser evidence in [013 handover](../ts-rt-013-handover.md); real DNS/domain/provider delivery/inbox/mail-client verification is outstanding. |

The inspected historical 013 reconciliation records 1,083 unit checks, 268 messaging plus 67 realtime database records and six complete browser suites totaling 131. Its diagnostic failures are retained separately. Dedicated 001–005 handovers are absent; current source and executable tests establish those components. No prior benchmark establishes the combined 100,000-user/100,000-conversation/1,000,000-message target with 1,000 actual connected users at target message rates.

## Horizontal scaling boundary

Each realtime replica can receive the same PostgreSQL signal and independently notify its own current connections. That makes durable message/unread/receipt distribution a separate question from process-local activity. The connection manager currently iterates local room members and invokes each socket; merely installing a distributed Socket.IO adapter would not change that code path or merge typing/presence managers.

The supported initial topology remains one realtime replica. The passing two-instance exercise verified durable message/body/receipt delivery, selective instance stop, reconnection to the first instance, restart of the second and one-page durable recovery. It does not merge typing/presence or prove random load-balancer routing. Railway documents no sticky sessions, while the current client enables polling and WebSocket upgrade. Keep the existing transport until an evidence-based routing/activity design is implemented. [Railway scaling](https://docs.railway.com/deployments/scaling)
