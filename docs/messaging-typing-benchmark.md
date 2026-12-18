# Typing activity benchmark

TS-RT-009 measures two separate workloads: the actual in-memory production typing manager with controlled permission responses/time, and the actual metadata authorisation query against an isolated local PostgreSQL/PostGIS fixture. Neither is an end-to-end production capacity test. The [handover](ts-rt-009-handover.md) records real Socket.IO/browser correctness and safeguarding evidence separately.

Room typing has a separate [production-manager benchmark](chat-room-typing-benchmark.md), invoked with `npm run perf:chat-typing`. Its TS-CHAT-011A before-and-after results cover shared room projections, bilateral exclusions, event-loop scheduling, expiry and cleanup. The private-conversation measurements below retain their original date and scope.

## Reproduce

Use Node.js 24, locked dependencies and an explicitly disposable loopback database named `tutorseekers_messaging_test`. Set `MESSAGING_TEST_DATABASE_URL` privately using the existing [guarded fixture setup](messaging.md#local-verification-and-deployment), then run:

```sh
npm run messaging:benchmark:typing
```

The command exposes garbage collection for heap observations, runs the actual manager directly and writes aggregate JSON to ignored `dist/messaging-typing-benchmark/results.json`. It creates an owned random schema, applies existing migrations, seeds fictional accounts/conversations and removes the schema/pools even after failure. It never falls back to ordinary `DATABASE_URL`, runs on Railway or changes a production environment. No new migration or dependency is required.

## Method and bounds

Manager workloads use 1/100/1,000/10,000 connected composing sources, one conversation per source, one recipient account, an immediate start and a further-input refresh at three simulated seconds. Wave admission stays within the production queue, while a separate simultaneous 10,000-start overload measures intentional suppression. Additional cases cover three independent sessions of one participant, 100 rapid input signals, repeated start/stop, 100,000 malformed events, mass disconnect and server expiry.

The actual manager limits registered sources to 20,000, queued permission operations to 256 and physical in-flight lookups to 8. One indexed expiry queue and shared timer cover source and lookup deadlines. Same-user/session/conversation checks coalesce; independent sessions retain independent authorisation. No socket is simulated as disconnected merely to satisfy cleanup: the benchmark explicitly invokes its registered ownership disposer, just as real connection lifecycle cleanup does.

In-memory lookup responses are synthetic and do not measure database/network latency. Event rates divide observed counts by wall-clock manager workload duration; cleanup events are counted separately from workload throughput. Simulated time controls refresh/expiry and is distinct from wall-clock execution. Garbage-collected heap differences include runtime/JIT noise and can be negative. Harness-owned source arrays and cleanup closures are released before the final memory sample; zero retained manager diagnostics provide the stronger resource-ownership evidence.

The PostgreSQL fixture contains 100 conversations between two fictional eligible participants and a four-connection pool. Three serial samples each execute 100 fresh current-state lookups, followed by 100 lookups in waves of 8. A query proxy counts exactly 400 authorisation SELECTs; EXPLAIN adds one separate measurement. Before/after fingerprints cover complete message, conversation, participant, recovery-head and journal row contents, including timestamps, sequence/read/archive fields and access generations. Fixture seeding/ANALYZE are setup writes, excluded from the typing workload. Real restricted-grant and Socket.IO integration tests complement this fixture.

## Measured results

Recorded locally on 15 December 2026 with Node.js 24.10.0, Windows 10.0.19045, Intel Xeon W-2135. The final command passed all 14 manager workloads and 400 PostgreSQL lookups in 9.000 seconds including setup/cleanup. Each manager workload ended with zero sources, accounts, active contributions, aggregates, queued/in-flight operations, heap entries and timers after shutdown.

| Workload | Sources | Incoming signals | Workload user-room sends | Permission lookups | Workload ms | Cleanup ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Start + refresh | 1 | 2 | 2 | 2 | 3.943 | 0.305 |
| Start + refresh | 100 | 200 | 200 | 200 | 3.901 | 0.639 |
| Start + refresh | 1,000 | 2,000 | 2,000 | 2,000 | 28.303 | 3.134 |
| Start + refresh | 10,000 | 20,000 | 20,000 | 20,000 | 277.601 | 36.681 |
| Expiry | 10,000 | 20,000 | 20,000 | 20,000 | 202.792 | 35.353 |
| Three independent sessions, one participant | 3 | 6 | 2 | 6 | 0.279 | 0.052 |
| Three same-session tabs, one participant | 3 | 6 | 2 | 2 | 0.244 | 0.049 |
| Rapid input signals | 1 | 100 | 1 | 1 | 0.385 | 0.055 |
| Repeated start/stop | 100 | 1,100 | 1,100 | 600 | 11.666 | 0.336 |
| Simultaneous overload | 10,000 | 10,000 | 264 | 264 | 42.224 | 8.053 |
| Malformed packets | 1,000 | 100,000 | 0 | 0 | 54.600 | 0.954 |

The start/refresh 10,000-source workload observed approximately 72,046 incoming and 72,046 outgoing workload signals per wall-clock second. Malformed validation observed approximately 1,831,488 signals/second with zero SQL. These are in-process synthetic throughput observations, not sustained network/production rates. The complete JSON records incoming/outgoing wall rates for every workload, including the smaller expiry cases omitted from the table.

No workload exceeded eight physical lookups. Smooth wave admission retained at most 120 queued operations and 10,000 active contributions. Simultaneous overload reached exactly 256 queued/eight in-flight, admitted 264 starts and safely suppressed the remaining 9,736. Three sockets still produced one participant aggregate and two total start/refresh deliveries; the last removal added one stop delivery. Stops/disconnect cleanup are included separately from the workload send column.

At 10,000 active sources, measured retained heap growth was 24,377,288 bytes; after mass removal and releasing harness references it was 180,592 bytes over baseline. The expiry sample grew 24,098,112 bytes and ended 30,760 bytes above baseline. Runtime noise prevents a zero-byte leak claim; manager maps/indexes/timer diagnostics all reached zero. Small samples include positive and negative heap noise. The initial diagnostic incorrectly retained benchmark cleanup closures; releasing those harness references corrected the measurement without changing production cleanup.

The actual PostgreSQL serial observations were 7.038/6.748/6.768ms per fresh lookup, each sample containing 100 lookups. One hundred lookups admitted eight at a time through the four-connection pool took 213.880ms. EXPLAIN reported 4.554ms planning and 0.639ms execution. The target conversation used its primary-key index; tiny fixture metadata relations may use sequential scans. No message relation or body/history query appeared. Exactly 400 measured lookups issued 400 metadata SELECTs and left every durable fingerprint unchanged: zero typing-attributable writes or recovery records.

## Query planning improvement

The initial query repeated the complete canonical send predicate for sender and each recipient. Its three serial per-lookup observations were 13.737/13.729/13.515ms, and the captured EXPLAIN reported 9.166ms planning/1.292ms execution on the local 100-conversation fixture. Inspection showed that the canonical send policy validates the entire arrangement: all members must be active, linked, eligible and unbanned, the exact direct/supervised role arrangement and guardian link must pass, and all relevant blocks must be absent. Its only actor-dependent clause is active membership.

The final query reuses this same policy once for the authenticated sender and explicitly joins current active recipient memberships. Every selected recipient therefore satisfies the same actor-dependent membership condition and the shared complete arrangement. It introduces no alternative permission matrix or cached allow decision. Real PostgreSQL direct/supervised per-recipient policy tests passed, including all three supervised roles, blocks, closure, restrictions, guardian revocation, participant removal, profile/account suspension and invalid sessions. The final per-lookup samples above show lower local cost after eliminating duplicate policy planning; this is a before/after observation, not a promised speedup on other hardware. Initial evidence remains in `dist/ts-rt-009/typing-benchmark-before-query-simplification.json`.

## Estimated continuous-input volumes

These are arithmetic estimates, assuming one active source per typist, continuous genuine edits, an evenly spread three-second refresh interval, healthy service and no rate/queue suppression. Initial starts, stops, other application activity and multiple receiving sockets add work.

| Simultaneous typists | Incoming refreshes/second | Fresh metadata lookups/second | Direct recipient-room sends/second | Supervised recipient-room sends/second |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 33.3 | 33.3 | 33.3 | 66.7 |
| 1,000 | 333.3 | 333.3 | 333.3 | 666.7 |
| 10,000 | 3,333.3 | 3,333.3 | 3,333.3 | 6,666.7 |

The account's multiple sockets still aggregate into one displayed participant; same-session simultaneous lookups may coalesce, while different sessions require fresh validation. Recipient-room sends are not individual transport-packet counts. Ten thousand simultaneous starts can exceed the queue budget even when ten thousand smoothly admitted activity records fit in memory. Optional signals are dropped rather than creating unbounded SQL work. These estimates do not establish that the local database or Railway deployment can sustain the stated rates.

## Operational interpretation

Typing is bounded by connected sources and their selected conversations, not registered accounts or message-history size. Every accepted fresh start/refresh performs authoritative metadata validation; every character does not. Stops, expiry and disconnect require no SQL. No message body/history is queried, no PostgreSQL write/NOTIFY is generated, and no durable recovery position is advanced. A missed access notification cannot keep an allow cache alive: a fresh query governs the next admitted refresh, with server/client expiry bounding old display state.

Keep the existing single realtime replica and infrastructure. Database latency, full session-monitor work, Socket.IO transports, client fanout, garbage collection and production hardware need representative end-to-end load testing before a capacity commitment. The measured queue/concurrency limits deliberately prioritise bounded failure over guaranteed optional activity delivery.
