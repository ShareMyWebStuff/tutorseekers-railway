# Message receipt benchmark

TS-RT-011 measures the actual web receipt repository/views, signed body coverage, production acknowledgement coalescer and existing durable recovery factory against guarded local PostgreSQL. This is not an end-to-end network/browser load test or a production capacity claim. See the [handover](ts-rt-011-handover.md) for real Socket.IO/browser correctness evidence, and the [messaging guide](messaging.md#message-delivery-and-optional-read-receipts) for disclosure semantics.

## Reproduce

Use Node.js 24, the locked dependencies and an explicitly disposable loopback database named `tutorseekers_messaging_test`. Set `MESSAGING_TEST_DATABASE_URL` privately through the existing [guarded fixture instructions](messaging.md#local-verification-and-deployment), then run:

```sh
npm run messaging:benchmark:receipts
```

The command uses an owned random schema with all migrations and integrity triggers enabled. It seeds fictional eligible adults, closes its listener/pools and drops only that schema, including on failure. It never falls back to normal `DATABASE_URL`, runs on Railway or resets application data. Aggregate results go to ignored `dist/messaging-receipts-benchmark/results.json`; no message contents, account IDs, proof tokens, cursor values or query parameters belong in the artifact.

## Workloads and accounting

The fixture has 1,000 direct conversations between two fictional adults, including one conversation with 1,000 historical messages. Initial seeding creates 1,999 messages; a later measured workload adds 100 bodies, giving the artifact's final 2,099-message total. Migrations, initial seed creation and ANALYZE are setup work rather than receipt traffic. The bulk conversation/membership/initial-body seed uses one transaction so all normal deferred integrity checks remain enabled.

| Workload | Evidence checked |
| --- | --- |
| Most recent 100 of 1,000 bodies | Exact 901–1000 delivery; earlier unloaded coverage remains absent |
| One applied 100-body history page | The actual client coalescer waits 350 simulated milliseconds and submits one batch, independently of renders |
| Twenty duplicate acknowledgements | No changed receipt rows/revision, sender journal positions or receipt notifications |
| Two independent sessions, eight concurrent overlapping acknowledgements | Current session-bound proofs; already-confirmed coverage remains idempotent |
| First 1,000 full bodies in ten pages | At most eight witnesses per acknowledgement; exact interval union preserves missing evidence |
| 1,000 conversation projections | Twenty 50-ID operations, each with one set-based receipt SELECT rather than per-message queries |
| Private read followed by opt-in and 100 new reads | Earlier reads stay private; only newly advanced proved coverage is public; opt-out hides Read |
| Existing journal with 250 receipt entries | Three bounded 100-position pages, receipt-only invalidations and no message/count fetches |

The one-page coalescer case is not 100 separate network responses or proof tokens. Its monotonic clock controls only client batching; PostgreSQL and operation timings use actual wall time. The script invokes production factories directly, without an HTTP server or network latency. Real HTTP/API and browser tests cover their separate boundaries.

Instrumentation counts client-issued SQL statements, explicit INSERT/UPDATE/DELETE statements and their affected row counts. SQL trigger/function work is not misreported as zero: sender journal position deltas and committed notification counts are measured separately. Seed writes, direct backlog construction and preference setup are identified separately. A real ordered PostgreSQL notification barrier settles each sample before counts are recorded. No per-message timestamp or read-cursor history is introduced.

The production batch limit is 50 conversations, with one selected projection spanning at most 300 sequence positions. Acknowledgements/read updates accept at most eight witnesses. One compact receipt row per receiving membership holds at most 256 disjoint delivered/read fragments. Public coverage includes only the requesting sender's actual outgoing messages. Genuine mixed full-body delivery and verified receiver-own read gaps can compact internal intervals, while own-only claims create no receipt mutation. Read compression checks at most 512 gaps of at most 100 positions each in one indexed metadata query; missing or peer-authored positions prevent a bridge. Reaching the remaining fragment bound never fills an unreceived gap. Session and generation checks retire old authority without an arbitrary body-proof TTL.

## Plans, storage and scale estimates

The benchmark captures a real projection `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`. Only planning/execution time, relation/index names, actual rows and loops are retained; filters, bind values and private records are excluded. The projection uses current canonical adult direct permission metadata and a latest-message UUID/sequence lookup, without selecting message bodies. The fixture is intentionally limited to the workload above; it does not establish an index plan or latency guarantee for another deployment.

Storage observations include receipt-row count, mean PostgreSQL tuple bytes and total relation/index allocation, plus 1/8/64/256-fragment multirange sizes. Relation page/index overhead and fragment-heavy rows must be considered separately from a compact continuous-range tuple. Heap samples use exposed GC but include JIT/runtime noise; positive or negative differences are not a zero-byte leak proof. Successful fixture/listener/pool cleanup is reported separately.

The artifact also estimates 100/1,000/10,000 concurrent accounts using explicit assumptions: one eligible received message per account per minute, one delivery batch, public reads for half of those messages and one sender device, continuously for 30 days. These are arithmetic operation/storage estimates, not measured supported accounts or sustained throughput. Multiple devices, fragmentation, transport/auth traffic, other application requests and recovery retention add cost.

## Measured results

The final controlled measured command passed all eight workloads in **44.991943 seconds** including process startup and cleanup. The JSON's **43,782.027ms** interval starts after fixture creation/migration and ends before cleanup; it includes **40,804.399ms** of initial account/conversation/message seeding. This seed cost is part of the recorded result and was not bypassed by disabling constraints or triggers. No other build, database test or browser workload ran during measurement.

Environment: Node.js **24.10.0**, Windows **10.0.19045**, Intel Xeon **W-2135 at 3.70GHz**, 12 reported logical CPUs, eight fixture pool connections and local configured image `postgis/postgis:17-3.7`. The artifact did not capture the PostgreSQL minor version. Results are in `dist/messaging-receipts-benchmark/results.json`; these are local operation observations, not Socket.IO/HTTP round-trip latency or sustained capacity.

| Workload | Wall ms | Client-issued SQL statements | Explicit DML statements / affected rows | Receipt append calls | Sender journal positions | Receipt notifications |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Recent 100 of 1,000 bodies | 120.211 | 67 | 2 / 2 | 1 | 1 | 1 |
| One applied 100-body page and coalesced acknowledgement | 541.551 | 49 | 2 / 2 | 1 | 101 | 1 |
| Twenty duplicate acknowledgements | 589.525 | 460 | 0 / 0 | 0 | 0 | 0 |
| Eight concurrent overlapping acknowledgements across two sessions | 299.736 | 206 | 0 / 0 | 0 | 0 | 0 |
| 1,000 bodies in ten history pages and two acknowledgement batches | 371.674 | 283 | 4 / 4 | 2 | 2 | 2 |
| 1,000 conversations in twenty 50-ID projection batches | 421.314 | 180 | 0 / 0 | 0 | 0 | 0 |
| Private read, enable, new public read, disable | 177.658 | 99 | 4 / 4 | 1 | 3 | 1 |
| Replay 250 existing-journal receipt entries | 218.791 | 49 | 0 / 0 | 0 | 250 | 0 |

The coalesced case's **101 sender positions are 100 fixture message creations plus one receipt append**, not 101 receipt writes. Its wall time includes adding those bodies through the uninstrumented fixture seed before the measured production history/acknowledgement calls. The actual coalescer emitted one request after 350 simulated milliseconds and released its timer on stop. The eight-device-operation case overlaps coverage already acknowledged earlier, so its zero writes are an idempotency observation rather than eight new deliveries.

The read-consent case includes two private-cursor updates, one receipt row/revision update, three projections and two uninstrumented explicit preference updates. Its sender positions are one receipt append plus two generic preference reconciliation entries. Two committed receipt-preference notifications are recorded separately from its one receipt notification. Earlier private reads remained undisclosed and opt-out removed the Read projection.

The backlog's **250 positions are direct fixture construction through the real append function**, not writes caused by recovery reads. It replayed in three bounded pages, with no body or unread fetch. Conversely, the twenty duplicate acknowledgements still performed 460 current authentication/policy/transaction statements: zero writes does not mean zero database cost. All notification counts use a real ordered LISTEN barrier; synthetic barrier notifications are excluded from receipt counts.

### Query plan and storage

The captured final **one-conversation** projection plan recorded **6.308ms planning / 0.793ms execution**. The separate 50-ID workload measured twenty real set-based projection SELECTs; the artifact does not contain a separate 50-ID EXPLAIN. The captured plan used `conversation_pkey`, `conversation_participant_pkey`, `messaging_identity_pkey`, `user_pkey`, `messaging_profile_pkey`, `user_block_pkey`, `account_presence_preference_pkey` and `conversation_receipt_identity_idx`. Its bounded outgoing-author window and latest-message metadata lookup used `message_conversation_sequence_key`, the latter with LIMIT 1. Some irrelevant supervised-policy branches were never executed. This is a metadata/message-ID lookup, not a body/history scan or another permission implementation.

After the workload, one compact receiving receipt row occupied **133 PostgreSQL tuple bytes**; total receipt relation/index allocation was **49,152 bytes**. The table contains one populated relationship despite the 1,000-conversation query fixture. The observed allocation cannot be divided by one to predict ordinary per-row cost, and row/index/TOAST/page overhead remains separate from tuple estimates.

| Disjoint fragments in one int8 multirange | Observed PostgreSQL value bytes |
| ---: | ---: |
| 1 | 29 |
| 8 | 176 |
| 64 | 1,352 |
| 256 | 5,384 |

Heap was **9,725,880 bytes** before fixture setup, **13,795,344 bytes** while retaining its result state and **13,439,128 bytes** after cleanup. Runtime compilation, driver caches and retained aggregate evidence remain in-process; the positive residual is not treated as proof of a production leak or a zero-cost implementation. The command reported its notification listener, fixture pool and schema released. The independent post-command verifier found both task databases with zero fixture schemas/connections and no owned browser profiles or application listeners. The task database container remained available for subsequent verification.

### Arithmetic scale estimates

These use the stated 1.5 logical delivery/public-read updates per account per minute and ten populated receiving relationships per account. A logical receipt update also changes its conversation revision and recovery metadata; it is not one total SQL statement. Tuple estimates below use the observed compact 133-byte row and omit indexes, page/TOAST overhead, fragmented ranges, recovery retention and all ordinary messaging/authentication work.

| Concurrent accounts assumed | Logical receipt updates/second | Logical updates/continuous 30 days | Receiving rows at ten relationships/account | Compact tuple bytes only |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 2.5 | 6,480,000 | 1,000 | 133,000 |
| 1,000 | 25 | 64,800,000 | 10,000 | 1,330,000 |
| 10,000 | 250 | 648,000,000 | 100,000 | 13,300,000 |

These account levels were **not load-tested** by this command. Concurrent devices, permission checks, acknowledgement grouping, API limits and message rates change the operation cost. No monthly network volume or supported concurrency is inferred from these figures.

### Measurement history and limits

Both measured attempts passed all eight workloads. The first, before the author-minimisation review, took **44.474s** for the command, **43,335.009ms** for its recorded interval and **40,450.349ms** for seed setup; its one-ID plan was **5.634ms / 0.590ms** planning/execution. That complete earlier artifact is preserved as `dist/ts-rt-011/receipts-benchmark-first-results.json`. The final table above reflects the added incoming-author check, strict outgoing-author projection and bounded neutral-own read compression. These are privacy/correctness changes, not a claimed performance optimisation; local timings varied in both directions.

| Earlier successful workload | Earlier wall ms | Earlier client SQL statements |
| --- | ---: | ---: |
| Recent 100 bodies | 111.866 | 66 |
| One 100-body page and coalesced acknowledgement | 539.253 | 48 |
| Twenty duplicate acknowledgements | 546.490 | 440 |
| Concurrent overlapping devices | 256.988 | 198 |
| 1,000 historical bodies | 387.420 | 281 |
| 1,000 conversation projections | 411.120 | 180 |
| Read-consent boundary | 178.016 | 98 |
| Existing-journal backlog | 231.233 | 49 |

Pre-run source review corrected the seed's missing enclosing transaction before the first command; it is not reported as a failed measurement or a production change. No failed benchmark result was discarded. The benchmark's message history has one receiving author; a separate actual PostgreSQL regression applies and reads 1,000 alternating-author messages, confirms all 501 incoming bodies, retains one internal delivered/read interval and excludes receiver-own positions from public projections. It also verifies an unwitnessed peer body cannot be bridged. The benchmark does not simulate 100 separate body responses, a busy network, 10,000 browser accounts, a multi-replica deployment or production contention. The [historical typing](messaging-typing-benchmark.md), [presence](messaging-presence-benchmark.md), [recovery](messaging-recovery-benchmark.md) and [session monitor](realtime-benchmark.md) evidence remains unchanged and measures different work.
