# Optional presence benchmark

TS-RT-010 measures the actual ephemeral production presence manager separately from its current metadata query against an isolated PostgreSQL/PostGIS fixture. Controlled manager time exercises the default production deadlines. Wall-clock observations describe this local process, not production capacity or an end-to-end network load test. Real authenticated browser and Socket.IO correctness results belong in the [handover](ts-rt-010-handover.md).

## Reproduce

Use Node.js 24 and the locked dependencies. Privately set `MESSAGING_TEST_DATABASE_URL` to an explicitly disposable loopback database named `tutorseekers_messaging_test`, following the [guarded fixture instructions](messaging.md#local-verification-and-deployment), then run:

```sh
npm run messaging:benchmark:presence
```

The command exposes garbage collection, creates a random owned schema, applies the additive migrations, seeds fictional adults/conversations, and removes its listener, schema and pools independently after success or failure. It does not use ordinary `DATABASE_URL`, existing application data, Railway, or new environment settings. Aggregate results are written to ignored `dist/messaging-presence-benchmark/results.json`; no account IDs, session IDs, private content, parameters or raw EXPLAIN filters are printed.

## Workloads and ownership bounds

Smooth workloads admit 100, 1,000 and 10,000 sources in waves of 128, with an active peer per source. Separate workloads exercise simultaneous overload, three independent devices, three same-session tabs, 100 rapid activity signals per source, repeated subscription replacement, permission invalidation, five-minute inactivity with periodic permission renewals, malformed events, and subscription/participant/dependency edge caps. One held-query workload proves timed-out adapters retain their physical slots until settlement, preventing a timeout from bypassing the SQL concurrency bound.

Production limits are 20,000 registered sources, 40,000 retained accounts, 100,000 conversation subscription edges, 100,000 authorised participant edges, 200,000 internal relationship dependencies, eight physical permission operations and 256 queued operations. A source subscribes to at most 50 conversations with at most 100 current participants/dependencies. One indexed expiry queue and shared timer process at most 500 due entries per callback. Account entries with no sources/watchers expire after the 90-second permission lease; no registered-account-wide map is created.

Production timing is unchanged: five-minute inactivity, 30-second hidden-page grace, 15-second unexpected-disconnect grace, a 60-second ordinary-activity minimum, permission renewal at 60–75 seconds, a 90-second permission lease and 120-second client freshness. Ordinary input does not itself query PostgreSQL. Permission, preference, subscription and connection lifecycle work is counted separately.

Manager lookup responses are synthetic. Every emitted payload passes the production exact runtime validator, and JSON sizes count the serialized event name plus payload. Validation and JSON measurement costs are included in the observed workload time. Manager cleanup invokes its real connection disposers, releases harness references, advances through the real account/expiry deadlines, then stops the manager. Zero maps, edges, queued/physical work, expiry entries and timers provide stronger ownership evidence than a noisy heap difference. Garbage collection/JIT/runtime allocation can produce positive or negative heap deltas.

## PostgreSQL isolation and plans

The fixture contains 100 direct conversations between two eligible adults and a four-connection pool. Two private profile inserts and two explicit preference updates are setup writes; the latter produce two transactional preference invalidations. They are not ordinary activity. The measured query samples execute 100 empty-subscription, 100 one-conversation and 100 fifty-conversation batches, followed by 100 fifty-conversation batches admitted eight at a time. These 400 operations issue exactly 400 parameterized metadata SELECTs, rather than one query per participant/conversation.

A real production manager then uses the same store for its initial own-state and 50-conversation subscription lookups. One thousand ordinary activity calls add zero SQL. A real LISTEN connection and ordered notification barriers verify no application notification during the measured reads/activity. Fingerprints cover complete user, session, identity, profile, guardian, block, message, conversation, membership, recovery-head, recovery-journal and preference rows before and after. They detect changes to content, timestamps, sequences, reads, archives, access generations, preferences and journal state.

EXPLAIN runs separately for 0/1/50-conversation batches. Only planning/execution times and relation/index names enter the aggregate artifact. The query reuses the canonical complete send policy once per requested conversation, then filters current recipients by trusted adult eligibility and explicit opt-in. Internal relationship IDs support invalidation when an initially hidden peer becomes eligible or opts in; they never authorise public output or appear on the wire. Neither message history/body nor recovery-journal data is queried. Restricted-role and safeguarding correctness are verified independently by the real database integration suite.

## Measured results

Both controlled commands passed all 13 manager workloads, the held physical-slot case and 402 actual PostgreSQL lookups. The first took 50.063 seconds including setup/cleanup; after the targeted dense-fanout optimisation the second took 14.391 seconds. Both used Node.js 24.10.0 with exposed GC, Windows 10.0.19045, Intel Xeon W-2135 at 3.70GHz and local PostgreSQL 17.12. Root build/tests and other fixture/browser workloads were paused throughout each measurement.

Final aggregate results are in `dist/messaging-presence-benchmark/results.json`, timestamp `2026-12-15T22:33:23.906Z`. Distinct evidence remains at `dist/ts-rt-010/presence-benchmark-before-dense-fanout-review.json` and `dist/ts-rt-010/presence-benchmark-after-dense-fanout-optimization.json`, with corresponding `presence-benchmark-attempt-1.log` / `presence-benchmark-attempt-2.log`. The original timestamp is `2026-12-15T22:29:20.753Z`.

### Before the dense-fanout optimisation

| Workload | Sources | Incoming | Accepted activities | Workload sends | Metadata lookups | Workload ms | Cleanup ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Smooth | 100 | 300 | 100 | 400 | 200 | 18.557 | 3.229 |
| Smooth | 1,000 | 3,000 | 1,000 | 4,007 | 2,000 | 85.270 | 12.512 |
| Smooth | 10,000 | 30,000 | 10,000 | 40,078 | 20,000 | 666.971 | 117.218 |
| Simultaneous overload | 10,000 | 30,000 | 264 | 20,528 | 528 | 266.229 | 75.560 |
| Three independent devices, one account | 3 | 9 | 3 | 14 | 6 | 0.842 | 0.180 |
| Three same-session tabs, one account | 3 | 9 | 3 | 14 | 2 | 0.646 | 0.163 |
| Repeated activity | 1,000 | 102,000 | 1,000 | 4,007 | 2,000 | 126.846 | 13.288 |
| Subscription replacement | 1,000 | 6,000 | 1,000 | 11,007 | 4,000 | 161.758 | 10.357 |
| Global permission invalidation | 1,000 | 3,000 | 1,000 | 6,534 | 2,264 | 97.665 | 6.345 |
| Five-minute expiry and renewal | 1,000 | 3,000 | 1,000 | 13,007 | 6,000 | 182.668 | 11.112 |
| Malformed activity | 1,000 | 102,000 | 0 | 4,007 | 2,000 | 88.981 | 8.329 |
| 100,000 conversation edges | 2,100 | 6,300 | 2,100 | 8,215 | 4,100 | 644.609 | 91.246 |
| Dense maximum participant/dependency edges | 2,100 | 6,300 | 2,100 | 8,200 | 4,100 | 37,862.831 | 150.789 |

Lookups include registration/subscription and, in the expiry case, periodic permission renewal. The repeated/malformed workloads add 100,000 interaction packets after normal initial admission; the former accepts 1,000 and the latter accepts none. Neither adds an interaction-triggered SQL lookup. Already fresh empty unsubscriptions also avoid unnecessary queries. Lifecycle/private preference packets and safe empty snapshots are included in the send counts; these are individual source deliveries, not user-room fanout estimates or WebSocket frame counts.

No case exceeded eight physical lookups, one timer or the configured edge/map bounds. Smooth wave admission reached at most 120 queued operations. The simultaneous overload reached exactly eight running plus 256 queued checks, and only 264 activity sources had fresh authority: optional presence for the others was suppressed. The separate held-adapter case admitted eight running/256 queued operations and rejected 736 excess operations. After the 2,200ms lookup deadline, the physical count stayed eight and no ninth query started; after releasing those adapters and stopping the manager, queued/physical work and all state reached zero.

Smooth 10,000-source retained heap growth was 38,762,424 bytes and ended 180,704 bytes above baseline after ownership cleanup. The dense maximum-edge case retained 97,064,456 bytes and ended 5,432 bytes below baseline. Every case reached zero sources, accounts, subscription/participant/relationship edges, grace-session indexes, queued/physical operations, expiry entries and timers. Heap differences retain runtime noise and do not establish a zero-byte leak claim. An independent post-command PostgreSQL check found zero fixture schemas and zero other database connections.

The dense 100,000-participant/200,000-dependency case exposed a measured limitation: many subscribers share the same 100 offline peers, and unchanged target metadata repeatedly scanned each peer's watcher audience. It took 37.863 seconds despite satisfying all bounds and cleanup assertions. This result prompted the targeted optimisation below. The 100,000-conversation case has one repeated peer per source and a different fanout shape, so the two figures are not interchangeable. The original artifact remains available rather than being replaced by the improved result.

### Final manager remeasurement

The manager now remembers its last globally published `(status, preferenceVersion)` and skips unchanged-account watcher fanout. A new or renewed watcher still receives its own authoritative full snapshot. An actual status/version change visits the current watchers once; source leases, permission changes, replacement and disconnect still clear/rebuild grants independently. This is an in-memory output-work optimisation, not a cached permission allow decision or durable status. A separate real-manager unit regression proved the original repeated-fanout behaviour first, then bounded 100-viewer initial work and exactly 100 visits on the real Away transition.

| Workload | Sources | Workload sends | Metadata lookups | Workload ms | Cleanup ms | Watcher visits during workload |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Smooth | 100 | 400 | 200 | 16.367 | 2.344 | 0 |
| Smooth | 1,000 | 4,007 | 2,000 | 99.631 | 12.654 | 7 |
| Smooth | 10,000 | 40,078 | 20,000 | 846.202 | 114.469 | 78 |
| Simultaneous overload | 10,000 | 20,528 | 528 | 291.007 | 68.869 | 1 |
| Three independent devices | 3 | 14 | 6 | 1.288 | 0.229 | 1 |
| Three same-session tabs | 3 | 14 | 2 | 0.622 | 0.203 | 3 |
| Repeated activity | 1,000 | 4,007 | 2,000 | 139.220 | 18.908 | 7 |
| Subscription replacement | 1,000 | 11,007 | 4,000 | 139.353 | 13.122 | 7 |
| Global permission invalidation | 1,000 | 6,534 | 2,264 | 70.750 | 6.241 | 533 |
| Five-minute expiry and renewal | 1,000 | 13,007 | 6,000 | 181.297 | 10.440 | 1,007 |
| Malformed activity | 1,000 | 4,007 | 2,000 | 82.598 | 10.378 | 7 |
| 100,000 conversation edges | 2,100 | 8,215 | 4,100 | 680.945 | 65.039 | 15 |
| Dense maximum edges | 2,100 | 8,200 | 4,100 | 1,126.148 | 184.923 | 100 |

The dense workload dropped from 37,862.831ms to 1,126.148ms with identical sends, lookups and retained edge counts. That is a local before/after observation for this specific fanout pattern. Other cases did not all improve: smooth 10,000-source time changed from 666.971ms to 846.202ms. Validation/JSON/GC/runtime work and host variability remain part of these observations; no general throughput or latency guarantee follows from the dense-case improvement.

Final smooth 10,000-source retained heap growth was 39,033,448 bytes, ending 245,384 bytes above baseline; dense retained growth was 94,604,496 bytes, ending 210,680 bytes above baseline. Every final workload again reached zero ownership/maps, edges, grace sessions, queued/physical lookups, expiry entries and timers. Queue/concurrency caps and held-timeout physical-slot behaviour remained unchanged. Independent PostgreSQL cleanup again found zero fixture schemas and zero other connections.

### PostgreSQL observations

The first command recorded these server/query observations:

| Actual metadata query batch | Serial lookups | Mean ms/lookup | EXPLAIN planning ms | EXPLAIN execution ms |
| --- | ---: | ---: | ---: | ---: |
| Own settings, no conversations | 100 | 9.852 | 5.566 | 0.381 |
| One conversation | 100 | 10.501 | 6.270 | 0.756 |
| Fifty conversations | 100 | 13.348 | 6.086 | 3.799 |

One hundred fifty-conversation lookups admitted eight at a time through the four-connection pool took 407.715ms. All 400 sampled calls issued one metadata SELECT each. Two further actual-manager lookups covered registration and subscription; the following 1,000 activity calls issued zero queries, writes or application notifications. Complete fingerprints of all 12 durable tables remained unchanged. The two explicit setup preference writes took 48.611ms including their ordered notification barrier and produced exactly two preference notifications; those writes are separate from ordinary presence.

Plans used `conversation_pkey`, `conversation_participant_pkey` and `messaging_identity_pkey`. The queried relations were account preferences, conversation/member metadata, guardians, identities, profiles, sessions, users and blocks; tiny fixture relations sometimes used sequential scans. No message or recovery-journal relation appeared. These local timings include PostgreSQL planning/loopback/driver overhead in the serial means, while EXPLAIN reports server planning/execution separately. The fixture does not prove large-history or deployed database capacity; the SQL scope is bounded by requested memberships rather than message history.

The second command ran the identical SQL and fixture shape:

| Actual metadata query batch | Serial lookups | Mean ms/lookup | EXPLAIN planning ms | EXPLAIN execution ms |
| --- | ---: | ---: | ---: | ---: |
| Own settings, no conversations | 100 | 9.889 | 9.803 | 1.287 |
| One conversation | 100 | 9.920 | 9.387 | 1.367 |
| Fifty conversations | 100 | 13.636 | 14.599 | 7.705 |

The final concurrent 100-by-50 batch sample took 784.682ms. Its explicit preference setup took 37.592ms and again produced exactly two preference invalidations. The unchanged SQL's different concurrent/EXPLAIN observations are retained as local variability, not attributed to the in-memory optimisation. Final query counts, zero interaction SQL/writes/NOTIFY, all 12 fingerprints and relation/index evidence matched the first command.

## Network arithmetic and operational limits

The result artifact reports JSON sizes and 30-day arithmetic for 100, 1,000 and 10,000 continuously active concurrent accounts, while distinguishing 100,000 registered accounts. One active socket per account sends at most one ordinary activity signal per minute; each permission renewal emits one snapshot and one private preference packet. The estimate assumes one authorised peer and renewal every 60–75 seconds. TLS, Socket.IO/TCP framing, authentication/integrity traffic, starts/stops, visibility/status changes, more peers, subscription changes and multiple devices add bytes/work. Registered accounts without a connected source generate no presence activity.

These extrapolations are traffic estimates, not measured monthly usage or a capacity commitment. Synthetic queue admission, local SQL, actual socket integration and browser correctness answer different questions. Keep the existing single realtime replica; database latency, authentication monitoring, real socket fanout, garbage collection and deployed hardware require representative end-to-end measurement before a production capacity claim. Under overload, optional presence is safely suppressed rather than creating unbounded work.

The measured/example JSON sizes are 35 bytes for ordinary activity, 52 for visible-state publication, 332 for a one-peer snapshot and 104 for the private preference packet. They include the event-name array wrapper, UUID-sized example IDs and one-digit sequence/preference versions. Actual identifier/version lengths and transport framing change these sizes.

| Continuously active concurrent accounts | Activity signals/second | Renewal lookups/second | Activity signals/30 days | Snapshot packets/30 days | JSON traffic/30 days, decimal GB |
| --- | ---: | ---: | ---: | ---: | ---: |
| 100 | 1.67 | 1.33–1.67 | 4,320,000 | 3,456,000–4,320,000 | 1.658–2.035 |
| 1,000 | 16.67 | 13.33–16.67 | 43,200,000 | 34,560,000–43,200,000 | 16.580–20.347 |
| 10,000 | 166.67 | 133.33–166.67 | 432,000,000 | 345,600,000–432,000,000 | 165.802–203.472 |

One private preference packet per snapshot is included in the byte arithmetic. These are explicit continuous-use assumptions for a 30-day month, not observed usage by 100,000 registered users or proof the service can sustain those rates.

## Diagnostic history

There was no failed measured benchmark command: both commands passed their assertions. The first still exposed the substantial dense-fanout cost, which was fixed and remeasured without hiding the original result. The account/privacy integration diagnostic initially failed because its fixture attempted to rewrite immutable revoked guardian history; it was corrected to insert a new valid relationship and passed, retaining safeguarding assertions. A separate in-memory security probe first used the wrong Node ESM/CommonJS import mode, then reproduced an equal-version stale private eligibility hint; the root manager fixed that race before these benchmarks. Neither authoring diagnostic is presented as a performance measurement. The [handover](ts-rt-010-handover.md) retains the broader validation history.
