# Chat release readiness

**TS-CHAT-032 · PENDING STAGING**. Use this checklist for one reviewed revision. Record the SHA, environment, operator, date, feature set, observed result and evidence reference for each row. L means local or CI evidence is possible. S means repeat on isolated Railway staging. Mark a disabled optional feature out of scope with a reason. Keep its release decision open.

Start with the [Railway staging guide](chat-railway-staging.md) and finish with the [owner acceptance sheet](chat-user-acceptance-testing.md). No Railway deployment, remote load exercise or manual acceptance is recorded here.

## Release checklist

| Check | Where | How to check | Expected evidence |
| --- | --- | --- | --- |
| [Revision and builds](../.github/workflows/verify.yml) | L + S | Match Git SHA across services and the three passing jobs. Check `node -v`, run `npm ci` with development dependencies, `npm run build` and `npm run realtime:build` at root | Node 24.x, locked install, both build outputs, intended public realtime URL compiled into web |
| [Services and probes](realtime/runbook.md) | L + S | Start web with `npm start` and one realtime with `npm run realtime:start`. GET web `/api/health/live` and `/api/health/ready`, realtime `/health` and `/ready` | Four 200s. Web readiness checks connectivity only. Realtime also needs grants and a subscribed listener |
| [Data recovery](chat-production-deployment.md#prepare-and-drain-manual) | S | Confirm private PostgreSQL target, durable volume, PostGIS availability, snapshot age and a timed restore including both file stores when used | Restored isolated copy opens, ledger and file metadata agree, recovery owner and last compatible binaries recorded |
| [Migration and roles](chat-production-deployment.md#preflight) | L + S | Rehearse on disposable data. In an authorised change window drain processes, run before check, `npm run db:migrate` once in filename order, run the database after check, [plan, review, apply and verify runtime grants](database-role-provisioning.md), then run web and realtime after checks separately | `app_migration` through 048, PostGIS installed, no mandatory failures or unknowns. Investigate warnings and tied timestamp evidence. No automatic down migration |
| [Connection budget](realtime/runbook.md#database-connection-exhaustion-or-slow-queries) | S | Compare pool maxima, dedicated listener, workers, operator headroom and deploy overlap with DB limits. Observe waits during recovery | Distinct private logins to the same DB, no growing queue or saturation, LISTEN survives or resubscribes |
| [Better Auth](../src/lib/auth-options.ts) | L + S | Verify exact HTTPS origin, stable service secret, session expiry and revocation. Inspect cookie attributes without copying values. Test rejected foreign origin and optional [Google callback](../README.md#google-authentication) | Secure HttpOnly session cookie scoped to web, no credentials sent to realtime, correct account after login and logout. Google enabled only with both credentials and matching redirect |
| [Live path](realtime.md) | L + S | Observe a successful `/api/realtime/ticket` POST, Socket.IO handshake and secure upgrade, room ACK and live UI. Interrupt and restore the network | Exact allowed web origin, fresh single-use ticket per attempt, one settled socket per signed-in tab, authorised catch-up in order, cooldowns respected |
| [Rooms](chat-room-administration.md) and [membership](chat-rooms.md) | L + S | Run owner tests for six draft configurations, deliberate publication, tutor ownership, join requests, leaving, bans, suspension and archive | No automatic membership. Deny ineligible, unverified, underage, unknown-age and supervised participation as applicable. Archived reads require continued authority |
| [Features and read state](chat-rooms.md) | L + S | Compare flags with the [configuration table](chat-railway-staging.md#feature-settings). Send between tabs, paginate, read, reconnect and exercise enabled actions | Correct order, one copy, private unread state, no earlier room content, no new writes through disabled features |
| [Moderation](chat-room-moderation.md) and [safeguarding](chat-security-safeguarding-assurance.md) | L + S | Assign an operator, test reports, privileged review, removal and read-only posting mute. Repeat on an already open tab | Protected evidence stays restricted, audit retained, removals apply on replay, ordinary moderation cannot open protected cases |
| [File pipeline](ts-chat-027-handover.md#railway-and-cloudflare-rollout) | L + S | Check private quarantine and published buckets, worker health and independent status. Exercise allowed, rejected, pending and scanner-outage cases | No public objects, no unapproved delivery, only currently authorised downloads. No scanner bypass. Actual R2 and proxy tests require staging |
| [Retention](chat-attachment-operations.md#recovery-procedures) | S | Observe worker cleanup of abandoned fixtures, separately drain expired [content metadata](chat-production-deployment.md#content-metadata-grants-and-retention-ts-chat-019a) | Queue recovers. Retain evidence, originals and protected or withdrawn files pending authorised disposition. Reconcile unknown objects before any intervention |
| [Operations](realtime/runbook.md) | S | Name an on-call owner, review redacted snapshots and independent probes. Exercise a controlled restart and feature disablement | Recovery observed without growing pools, leases or connections. No secrets, personal data, message text, filenames, keys or payloads in evidence |
| [Rollback](chat-production-deployment.md#failure-and-rollback) | S | Rehearse restricting traffic, disabling writes, draining and selecting a schema-compatible release. Repeat negative access tests | Current grants, evidence and visibility protections survive. Use forward repair or stay offline if older code cannot enforce current policy |

## Open staging observations

Use a dedicated synthetic cohort and synchronised clocks. Record durations, counts, status codes, feature state and relative times only. Avoid raw HAR files, socket frames, screenshots of private content and unredacted traces. Inconclusive samples stay open.

### CHAT-R73E · P3 · PENDING STAGING

One switch via directory took **5,513 ms**. Directory headers arrived at 61 ms but its leg took about 4,900 ms. No 429, 503 or auth cooldown occurred. The socket was connected. All required pooled p95 targets passed in [031C](chat-performance-scalability.md#ts-chat-031c--final-navigation-performance-and-authentication-optimisation).

1. In Chromium use Back to Chat Rooms from A, then Open chat for B and return. Compare manual navigation with the same automated clicks on the same device and network. Start before the first click. Record link visibility, actual second click, target viewport, composer, room ACK and live UI. End at the last readiness event.
2. Compare request start, DNS/connect/TLS where applicable, first byte and final byte for the directory route with available server or proxy request completion times. Compare an ordinary same-origin request and a second network. Late server completion after early headers suggests streaming or upstream work. A fast server and slow transfer suggests network or proxy delay. Without both boundaries leave attribution open.
3. Compare final bytes with main-thread long tasks, React commit, style/layout and next paint. Check delayed input dispatch or blocked tasks separately from rendering. Compare the first usable link and frame with the driver's detection and click. A gap confined to automation suggests driver scheduling. Preserve slow samples and failed attempts separately.

### CHAT-R73F · P2 · PENDING STAGING

One mobile cold start observed **two Engine.IO clients and one room subscription**. This alone proves neither duplicate authorised subscriptions nor a persistent leak.

1. Isolate one signed-in tab and one realtime instance. Enable `OPERATIONAL_METRICS_ENABLED=true` on realtime with info logs for this check. Take an idle baseline of `network_transports`, `network_sockets`, `network_roomSubscriptions` and `network_joinedRoomSubscriptions` in private `realtime_runtime_snapshot` events. Count logical views including pending ones and their joined subset separately. A joined view can be revalidating. A count cannot certify access.
2. Log in and immediately open a room. Record browser connection start, upgrade, room acknowledgement, disconnect and close times. Switch A/B rapidly, refresh and repeat. Then interrupt and restore networking. Confirm one live delivery, closure of the previous transport and renewed current-room authority. Repeat with a second tab and account for each tab independently.
3. Hold each steady checkpoint across two normal 60-second snapshot intervals after recovery. Correlate with browser timing because short overlaps may fall between samples. In a single active room expect one settled transport, socket and joined view per participating tab. Leave the room for the directory. Views should return to baseline while the signed-in provider may remain. Sign out and close tabs. Sockets and transports should also return to baseline.
4. A bounded handover drains the old transport and stabilises without duplicate delivery. Investigate retained views or sockets after disconnect and recovery deadlines, rising counts over cycles, or duplicate acknowledgements or deliveries. Escalate confirmed access violations immediately. Restore the prior metrics setting. No identifiers or extra public diagnostics are needed.

## Staged capacity review

Follow the [existing profiles and limits](chat-performance-scalability.md#8-concurrency-profiles). Each stage is **PENDING STAGING**. Compare distributed and popular rooms separately. The repository harness creates isolated local services and fixtures. Never point its seed, reset, cleanup or qualification commands at Railway. Use the profiles as workload specifications only for a separately approved, budgeted staging exercise.

| Stage | Scope | Decision before increasing load |
| --- | --- | --- |
| 1 | Synthetic accounts, functional and negative access checks | Confirm authority, recovery, moderation and cleanup |
| 2 | Small controlled cohort using fictional data | Review both observations, usability, error rates and resource headroom |
| 3 | If authorised and affordable, baseline 50 users, 120 steady seconds at 2 sends/s | Review latency, verified deliveries and resource recovery |
| 4 | Only after stage 3, moderate 100 users, 180 steady seconds at 4 sends/s | Repeat the same checks and review budget and tail behaviour |
| 5 | Higher concurrency | Require explicit capacity, cost and topology review first |

Use the [031C measurement definitions](chat-performance-scalability.md#measurement-contract) for comparable timing. Record p95 for normal room navigation and live visibility **below 1,000 ms** each, and older history **below 750 ms**. Retain sample counts, failures, timeouts, extremes and 429 deadlines. Compare CPU, RSS, event-loop delay, database connections, pool waiting, listener state, socket and view counts, delivery delays, HTTP errors and scanner/queue failures before, during and after. Stop escalation on access failures, missing or duplicate delivery, unexplained delays, persistent waits, errors, capacity pressure or failure to drain.

Local sampled results cannot establish Railway capacity. In 031B the 250-user all-recipient popular-room correctness exercise observed 2,515 ms p95. Full fan-out, constrained reloads and mandatory authentication cooldowns remain risks. See [the historical results](chat-performance-scalability.md) for scope and untested loads. Keep one realtime instance.
