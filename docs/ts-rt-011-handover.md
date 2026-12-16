# TS-RT-011 — Message delivery and read receipts

Work began on 16 December 2026 from clean `main` at `b3861d5`. TS-RT-011 is implemented and locally verified: all 30 acceptance criteria, required validation commands, three consecutive complete receipt runs and existing browser regressions passed. Fictional screenshots, measurements and diagnostic history are preserved below. The disposable task container and anonymous volume were removed after fresh clean-resource verification; the cached image and four normal containers were preserved. No production database, normal environment, Railway deployment, commit, push or TS-RT-012 implementation was changed.

## 1. Executive summary

Sending and submission failures retain the existing draft/idempotency flow. Sent means PostgreSQL committed the message. Delivered requires an eligible recipient to acknowledge authorised full content after applying it. Read requires committed visible-reading progress, current adult-direct permission, enabled consent and matching disclosure witnesses. Supervised and under-18 conversations expose submission feedback only. Read sharing defaults off independently of presence.

## 2. Architecture overview

The existing web API, trusted Better Auth actors, one Socket.IO connection and bounded dispatcher remain in use. Full content pages carry a signed, session/generation-bound coverage witness. The client applies content first, then coalesces acknowledgement in an independent lane. PostgreSQL stores exact compact coverage and consent/policy generations. Minimal committed signals invalidate authorised metadata; the existing durable sync owner repairs missed signals.

```mermaid
sequenceDiagram
    participant C as Existing composer
    participant API as Existing message API
    participant DB as PostgreSQL
    C->>API: Submit body and original logical UUID
    API->>DB: Current permission; idempotent transaction
    DB->>DB: Persist unique message and sequence
    DB-->>API: COMMIT
    API-->>C: Authoritative persisted message
    C->>C: Show Sent and complete matching draft submission
    Note over C,DB: Lost acknowledgement retains UUID; recovery or explicit retry reconciles safely
```

## 3. Message status definitions

Sending describes an outstanding submission; no duplicate optimistic bubble is created. Sent requires a committed authoritative response or exact own-message idempotency correlation. Delivered and Read are optional authorised recipient metadata. Definitive rejection preserves the authorised draft and explicit retry. An uncertain network outcome is labelled as unconfirmed; it never triggers automatic resend. Privacy withdrawal or unknown authority may remove recipient metadata while preserving Sent.

## 4. Database schema changes

Additive migration `014_messaging_receipts.sql` preserves migrations 001–013. Account preferences gain `sendReadReceipts` and `readReceiptGeneration`; the existing version protects changes to either independent setting. Conversation metadata gains `receiptPolicyGeneration` and `receiptRevision`, without changing message ordering or activity timestamps. Lazy `conversation_receipt` rows contain participant-scoped delivered/public-read `int8multirange` coverage and the generations that authorise it. No read/delivery timestamps or per-message activity history are added.

The existing recipient journal gains a receipt-metadata kind, using the same commit-ordered heads, retention cap and cleanup. A genuinely applied mixed-author body page may retain its exact interval internally; own-only claims create no receipt row, revision, peer journal or notification. Public projections intersect coverage only with actual outgoing messages authored by their requesting viewer, so the counterpart's own-message positions disclose nothing.

Read evidence starts from actual witnessed incoming advancement. Its current-generation internal intervals may bridge only fully populated receiver-owned gaps of at most 100 sequence positions, checking at most 512 candidates in one indexed metadata query. These are neutral compression positions, never public own-message reading claims. A missing sequence or any unreceived peer-authored message prevents bridging. This keeps an ordinary 1,000-message alternating exchange compact without filling an unreceived history gap. A 256-fragment cap retains previous confirmation and conservatively declines excess genuinely disjoint evidence. Historical messages are not backfilled from private cursors.

## 5. Delivery acknowledgement implementation

Only authorised full message responses can issue signed witnesses. Witnesses bind the receiving user/session, conversation, actual returned coverage, current read-access generation, receipt-policy generation and consent generation. Current database session validity is authoritative; there is no arbitrary short lifetime that would invalidate a legitimate long reading session. Sender append, preview, unread counts, presence and Socket.IO notifications cannot manufacture delivery. The client records only actually retained body UUIDs and acknowledges after state application, splitting every sequence gap.

```mermaid
sequenceDiagram
    participant R as Recipient browser
    participant API as Existing web API
    participant DB as PostgreSQL
    participant RT as Existing realtime service
    participant S as Sender devices
    R->>API: Retrieve authorised bounded full content
    API-->>R: Bodies and signed exact-coverage witness
    R->>R: Apply retained bodies to current state
    R->>API: Coalesced delivery acknowledgement
    API->>DB: Validate owner, current policy and coverage; merge exact ranges
    DB-->>RT: Committed receipt invalidation
    RT-->>S: Minimal authorised metadata change
    S->>API: Fetch current bounded receipt projection
    API-->>S: Authorised Delivered ranges
```

## 6. Read receipt implementation

The existing read endpoint continues advancing the private cursor and owner unread state. Optional public receipt work uses immutable witnesses captured under the actual visible-reading conditions. It adds only newly advanced, genuinely witnessed coverage under the current consent and policy generations. Read implies Delivered for that exact coverage. A legacy sequence-only call continues to update private state without publishing activity.

```mermaid
sequenceDiagram
    participant R as Visible recipient history
    participant API as Existing read endpoint
    participant DB as PostgreSQL
    participant S as Sender
    R->>R: Confirm existing contiguous visible-read conditions
    R->>API: Batched private position and captured witnesses
    API->>DB: Lock current policy and consent before private update
    DB->>DB: Advance private cursor and eligible public intersection
    DB-->>API: COMMIT
    DB-->>S: Authorised minimal receipt invalidation
    S->>API: Fetch current projection
    API-->>S: Permitted Read coverage
```

## 7. Private and shareable read-position separation

`conversation_participant.lastReadSequence` remains the private unread cursor. It is never returned as another participant's receipt. Public read ranges are separately scoped by active consent and policy generations. A raw private cursor, delivery proof, older history window or the largest retrieved sequence cannot imply earlier public reading or delivery.

## 8. Prevention of retroactive disclosure

Every actual off/on toggle changes the read-sharing generation. Public coverage from a previous generation is not projected in a new one. Only the intersection of a genuine private advance and current, observation-bound witnesses can be added. Off-observed requests held across enable, and old-enabled requests held across off/on, remain private-only. Permission epochs also retire proofs across block/unblock, closure/restoration and eligibility changes, including transitions that intentionally preserve private historical read access.

## 9. Privacy preference behaviour

The existing privacy service and shared optimistic version remain authoritative. Negotiated v2 requests add **Send read receipts** independently; omitted settings are preserved. Legacy default GET/PATCH keeps its exact three-field presence contract. Existing `presence:preference` payloads remain unchanged. A separate own-account receipt preference event is sent on actual relevant changes, not added to connection or freshness timers. Conflicts require explicit refresh rather than silently retrying an obsolete opt-in.

```mermaid
sequenceDiagram
    participant R as Recipient with sharing off
    participant API as Existing read endpoint
    participant DB as PostgreSQL
    participant S as Sender
    R->>API: Genuine private read
    API->>DB: Advance private cursor and own unread state
    DB-->>R: Confirm private progress
    Note over DB,S: No peer public-read range, notification or recovery position is created
    Note over R,S: Later enabling does not disclose this earlier private read
```

## 10. Safeguarding and eligibility matrix

| Arrangement/account | Delivery disclosure | Read disclosure |
| --- | --- | --- |
| Current eligible adult-direct relationship, both parties eligible | Genuine acknowledged coverage | Optional, current witnessed consent only |
| Read sharing off | Delivery remains independent | None |
| Under-18, unknown eligibility or suspended party | None | None |
| Supervised conversation | None | None |
| Block, closure, restriction, removed participant or uncertain policy | None | None |
| Administrator | No automatic privilege | No automatic privilege |

The complete current send arrangement is required even where historical reads remain allowed. All identity, age, role and eligibility decisions use existing trusted server records. Reset signals disclose no hidden reason or raw activity.

## 11. Multiple-device behaviour

Recipient devices merge exact durable coverage in PostgreSQL. Duplicate or older acknowledgements cannot reduce or duplicate it. Independent sender sessions reconcile the same authorised projection. One device's disconnect does not erase durable progress. Preference and permission changes clear affected cached metadata and fence outstanding responses. User/session-scoped client work is cancelled on account changes.

```mermaid
sequenceDiagram
    participant R as Recipient device
    participant DB as PostgreSQL
    participant B as Online sender device
    participant A as Reconnecting sender device
    participant API as Existing sync and metadata APIs
    R->>DB: Commit eligible delivery/read coverage
    DB-->>B: Minimal receipt invalidation
    B->>API: Fetch authorised receipt metadata
    A->>API: Existing durable sync from acknowledged cursor
    API-->>A: Receipt-metadata invalidation
    A->>API: Fetch current bounded receipt projection
    Note over A,API: Receipt-only repair does not reload history or unread counts
```

## 12. Real-time event contracts

`conversation:receipts-changed` contains exactly `{version:1,conversationId,reset}`. Ordinary progress has a UUID and `reset:false`; a generic withdrawal may use null only with `reset:true`. `receipts:preference` is private to the owner's authenticated devices and contains only version, eligibility, saved effective read flag and optimistic preference version. No body, precise timestamp, private read position or recipient-selection input is carried. Actual target selection rechecks current policy.

## 13. Durable recovery integration

Receipt metadata reuses the existing content-free recipient journal. Negotiated sync v2 can return scoped `receipts.changed`; legacy v1 receives its established coarse conversation invalidation. Receipt-only pages use the independent metadata lane and update receipt indicators without refetching preview content, normal summaries, counts, drafts or message bodies, or changing inbox order. The candidate checkpoint is retained until metadata application succeeds. Initial/full reconciliation includes the currently bounded receipt views. Existing online/visible integrity recovery repairs silently missed notifications without a new poller or service.

```mermaid
sequenceDiagram
    participant O as Owner privacy settings
    participant DB as PostgreSQL
    participant RT as Existing listener and dispatcher
    participant S as Sender interfaces
    O->>DB: Disable sharing using expected version
    DB->>DB: Advance consent generation; journal current metadata invalidation
    DB-->>RT: Committed preference withdrawal
    RT-->>S: Generic reset without private reason
    S->>S: Clear public read display and fence old requests
    S->>DB: Fresh authorised metadata request
    Note over S,DB: Delayed former responses cannot restore withdrawn reading
```

## 14. Idempotency and retry handling

Submission retains the existing sender-scoped logical UUID, authoritative persisted responses and guarded draft completion. Receipt acknowledgements use a separate 350 ms coalescing lane, one current conversation operation, bounded pending witnesses and finite retries respecting Retry-After. Permanent denial stops optional work. Logout aborts account-owned requests; ignored-abort responses cannot hydrate a new account. Ordinary receipt traffic cannot queue known privacy/session withdrawal behind an entire receipt burst.

## 15. Performance measurements

The final guarded PostgreSQL benchmark passed all eight workloads on Node 24.10.0 / Windows 10 with an Intel Xeon W-2135 and the configured `postgis/postgis:17-3.7` image. Command time was 44.992s; measured fixture/workload time was 43.782s, including 40.804s to seed the initial 1,999 messages. The final fixture had 1,000 conversations and 2,099 messages. This directly exercises production factories and the client coalescer; it does not measure HTTP or Socket.IO network latency. An earlier successful eight-workload run is retained separately; the table below uses the final coverage implementation.

| Measured operation | Wall time | Evidence |
| --- | --- | --- |
| Recent 100 of 1,000 bodies | 120.211 ms | One receipt journal advance/committed notification; earlier unloaded coverage absent |
| One 100-body applied page | 541.551 ms | One acknowledgement after controlled 350 ms client batching; includes adding 100 fixture bodies |
| Twenty duplicate acknowledgements | 589.525 ms | Zero DML rows, receipt journal advances or committed receipt notifications |
| Eight concurrent overlapping acknowledgements from two sessions | 299.736 ms | Zero additional DML, journal advances or committed receipt notifications |
| 1,000 bodies in ten history pages | 371.674 ms | Two acknowledgements, four explicit DML rows and two receipt journal advances/notifications |
| 1,000 conversations in 50-ID batches | 421.314 ms | Twenty projection SELECTs; no per-message query |
| Private read, enable, fresh 100 reads, disable | 177.658 ms | No earlier private disclosure; opt-out removes public Read |
| 250-entry receipt-only backlog | 218.791 ms | Three bounded pages; no body or count fetches |

The 100-body case's sender journal delta 101 includes 100 fixture message creations and one receipt. The backlog's 250 positions are deliberately seeded. Neither is reported as receipt mutation amplification. The focused real-browser B check independently measured 396.782 ms from held-body release to acknowledgement dispatch, then proved that Sent survives an uncommitted acknowledgement, Delivered follows commit, and Read waits for the actual modal/visible-read gate. Complete final-browser measurements follow below. See [full accounting and results](messaging-receipts-benchmark.md).

## 16. Database query and storage impact

Exact range union is participant-scoped, with no per-bubble receipt query. The measured projection used indexed conversation/participant/message lookups, 6.308 ms planning and 0.793 ms execution for its sampled one-conversation selected window. One continuous-coverage receipt tuple measured 133 bytes; the relation/index allocation was 49,152 bytes. PostgreSQL multiranges with 1/8/64/256 fragments occupied 29/176/1,352/5,384 bytes respectively. Fragment-heavy storage therefore differs materially from a continuous interval.

Heap samples were 9,725,880 bytes before the fixture, 13,795,344 during it and 13,439,128 after cleanup. Runtime/JIT retention makes these snapshots unsuitable as a zero-leak claim; separate checks confirmed listener, pool and schema teardown. One lazy receipt row holds at most 256 exact fragments per coverage set, conservatively withholding excess disjoint evidence. The 1,000-message alternating-author PostgreSQL regression independently confirms 501 incoming messages can still reach the latest Read using one internal interval per coverage set, while a deliberately unobserved peer message remains absent.

Illustrative arithmetic assumes one eligible received message per concurrent account/minute, one delivery operation, 50% public reads and one sender device. For 100/1,000/10,000 concurrent accounts that is 2.5/25/250 receipt mutations per second. At ten active relationships/account, the measured 133-byte tuple implies 133,000/1,330,000/13,300,000 tuple bytes before indexes, pages, fragmentation, journal retention and transport/auth work. These are estimates, not measured capacity or prices; registered customers are distinct from concurrent receipt traffic.

## 17. Accessibility implementation

Outgoing status uses the existing timestamp area and Lucide icons: neutral single Check for Sent, neutral double Check for Delivered, and blue double Check plus visible **Read** text. Each wrapper has a matching `role=img`, concise accessible label/title and decorative hidden icon. The visible description supplements colour; status transitions create neither per-message live announcements nor tab stops. Incoming messages have no outgoing indicator, and supervised messages expose only the sender's Sent status. No precise receipt timestamp appears.

Sending retains the existing composer `aria-busy`, visible feedback and synchronous duplicate-submit prevention without an optimistic duplicate bubble. Actual composer/dialog alerts distinguish definitive **Message could not be sent** from **Message submission could not be confirmed**, preserve the authorised draft and explain explicit retry. Actual React tests cover state application before acknowledgement, immutable read witnesses, stale preference/reset fences, receipt-only recovery, and retained focused editor/caret/body. Six-width long Unicode/subject/draft, keyboard/touch, anchor and typing/presence coexistence checks passed in the final browser runs. Automated accessible-name/keyboard checks do not claim formal screen-reader certification.

## 18. Files created and modified

The final change contains 28 created and 49 modified files. Ignored aggregate test/benchmark artifacts and fictional screenshots live under `dist/`; they are evidence, not application source.

Created:

- [benchmarks/messaging-receipts.ts](../benchmarks/messaging-receipts.ts)
- [db/migrations/014_messaging_receipts.sql](../db/migrations/014_messaging_receipts.sql)
- [docs/messaging-receipts-benchmark.md](../docs/messaging-receipts-benchmark.md)
- [docs/ts-rt-011-handover.md](../docs/ts-rt-011-handover.md)
- [shared/messaging-receipts.ts](../shared/messaging-receipts.ts)
- [shared/realtime/receipt-events.ts](../shared/realtime/receipt-events.ts)
- [shared/server/receipt-eligibility.ts](../shared/server/receipt-eligibility.ts)
- [src/app/api/messaging/conversations/[conversationId]/delivery/route.ts](../src/app/api/messaging/conversations/[conversationId]/delivery/route.ts)
- [src/app/api/messaging/receipts/route.ts](../src/app/api/messaging/receipts/route.ts)
- [src/components/messaging/message-receipt-status.tsx](../src/components/messaging/message-receipt-status.tsx)
- [src/hooks/messaging/use-message-receipts.ts](../src/hooks/messaging/use-message-receipts.ts)
- [src/lib/messaging/client/delivery-receipts.ts](../src/lib/messaging/client/delivery-receipts.ts)
- [src/lib/messaging/client/receipt-evidence.ts](../src/lib/messaging/client/receipt-evidence.ts)
- [src/lib/messaging/client/receipt-projections.ts](../src/lib/messaging/client/receipt-projections.ts)
- [src/lib/messaging/client/receipt-status.ts](../src/lib/messaging/client/receipt-status.ts)
- [src/lib/messaging/client/submission-status.ts](../src/lib/messaging/client/submission-status.ts)
- [src/lib/messaging/receipt-proof.ts](../src/lib/messaging/receipt-proof.ts)
- [src/lib/messaging/receipt-ranges.ts](../src/lib/messaging/receipt-ranges.ts)
- [src/lib/messaging/receipts.ts](../src/lib/messaging/receipts.ts)
- [tests/browser/messaging-receipts-browser.test.ts](../tests/browser/messaging-receipts-browser.test.ts)
- [tests/integration/messaging-receipts.test.ts](../tests/integration/messaging-receipts.test.ts)
- [tests/integration/realtime-receipts.test.ts](../tests/integration/realtime-receipts.test.ts)
- [tests/messaging-receipt-api.test.ts](../tests/messaging-receipt-api.test.ts)
- [tests/messaging-receipt-delivery.test.ts](../tests/messaging-receipt-delivery.test.ts)
- [tests/messaging-receipt-proof.test.ts](../tests/messaging-receipt-proof.test.ts)
- [tests/messaging-receipt-react.test.ts](../tests/messaging-receipt-react.test.ts)
- [tests/messaging-receipt-state.test.ts](../tests/messaging-receipt-state.test.ts)
- [tests/realtime-receipts.test.ts](../tests/realtime-receipts.test.ts)

Modified:

- [README.md](../README.md)
- [docs/messaging.md](../docs/messaging.md)
- [docs/realtime-benchmark.md](../docs/realtime-benchmark.md)
- [docs/realtime.md](../docs/realtime.md)
- [package.json](../package.json)
- [realtime/src/database.ts](../realtime/src/database.ts)
- [realtime/src/notifications/dispatcher.ts](../realtime/src/notifications/dispatcher.ts)
- [realtime/src/notifications/handlers.ts](../realtime/src/notifications/handlers.ts)
- [realtime/src/notifications/messaging-store.ts](../realtime/src/notifications/messaging-store.ts)
- [shared/account-privacy.ts](../shared/account-privacy.ts)
- [shared/messaging-sync.ts](../shared/messaging-sync.ts)
- [shared/messaging.ts](../shared/messaging.ts)
- [shared/realtime/database-event-types.ts](../shared/realtime/database-event-types.ts)
- [shared/realtime/database-events.ts](../shared/realtime/database-events.ts)
- [shared/realtime/events.ts](../shared/realtime/events.ts)
- [shared/realtime/index.ts](../shared/realtime/index.ts)
- [src/app/messages/messages-workspace.tsx](../src/app/messages/messages-workspace.tsx)
- [src/components/messaging/conversation-list.tsx](../src/components/messaging/conversation-list.tsx)
- [src/components/messaging/message-history.tsx](../src/components/messaging/message-history.tsx)
- [src/components/messaging/new-message-dialog.tsx](../src/components/messaging/new-message-dialog.tsx)
- [src/components/presence/privacy-settings.tsx](../src/components/presence/privacy-settings.tsx)
- [src/hooks/messaging/use-conversation.ts](../src/hooks/messaging/use-conversation.ts)
- [src/hooks/messaging/use-conversations.ts](../src/hooks/messaging/use-conversations.ts)
- [src/hooks/messaging/use-messaging-realtime.ts](../src/hooks/messaging/use-messaging-realtime.ts)
- [src/lib/account-privacy/api.ts](../src/lib/account-privacy/api.ts)
- [src/lib/account-privacy/repository.ts](../src/lib/account-privacy/repository.ts)
- [src/lib/messaging/api.ts](../src/lib/messaging/api.ts)
- [src/lib/messaging/client/api.ts](../src/lib/messaging/client/api.ts)
- [src/lib/messaging/client/messaging-recovery-controller.ts](../src/lib/messaging/client/messaging-recovery-controller.ts)
- [src/lib/messaging/recovery.ts](../src/lib/messaging/recovery.ts)
- [src/lib/messaging/repository.ts](../src/lib/messaging/repository.ts)
- [src/lib/messaging/service.ts](../src/lib/messaging/service.ts)
- [src/lib/messaging/views.ts](../src/lib/messaging/views.ts)
- [src/lib/presence/client/privacy-api.ts](../src/lib/presence/client/privacy-api.ts)
- [tests/browser/messaging-browser-fixture.ts](../tests/browser/messaging-browser-fixture.ts)
- [tests/browser/messaging-live-browser.test.ts](../tests/browser/messaging-live-browser.test.ts)
- [tests/browser/messaging-presence-browser.test.ts](../tests/browser/messaging-presence-browser.test.ts)
- [tests/browser/messaging-typing-browser.test.ts](../tests/browser/messaging-typing-browser.test.ts)
- [tests/browser/realtime-browser.test.ts](../tests/browser/realtime-browser.test.ts)
- [tests/integration/messaging-account-privacy.test.ts](../tests/integration/messaging-account-privacy.test.ts)
- [tests/integration/messaging-draft-access.test.ts](../tests/integration/messaging-draft-access.test.ts)
- [tests/integration/messaging-reply-permissions.test.ts](../tests/integration/messaging-reply-permissions.test.ts)
- [tests/integration/realtime-auth.test.ts](../tests/integration/realtime-auth.test.ts)
- [tests/integration/realtime-notifications.test.ts](../tests/integration/realtime-notifications.test.ts)
- [tests/messaging-history.test.ts](../tests/messaging-history.test.ts)
- [tests/messaging-recovery-client.test.ts](../tests/messaging-recovery-client.test.ts)
- [tests/messaging-recovery-controller.test.ts](../tests/messaging-recovery-controller.test.ts)
- [tests/messaging-sync-api.test.ts](../tests/messaging-sync-api.test.ts)
- [tsconfig.messaging.json](../tsconfig.messaging.json)

Migrations 001–013, dependencies, lockfile, normal environment, deployment configuration and repository instructions are unchanged.

## 19. Acceptance criteria checklist covering AC-001 through AC-030

| Criterion | Evidence target | Status |
| --- | --- | --- |
| AC-001 pending feedback | A/L; submission tests | PASS |
| AC-002 committed Sent | A/L; authoritative UUID reconciliation | PASS |
| AC-003 recipient content acknowledgement | B; signed body coverage/API/PG | PASS |
| AC-004 presence cannot deliver | A/B; no receipt from Online | PASS |
| AC-005 emission cannot deliver | A/B; held body/ACK | PASS |
| AC-006 committed permitted Read | D; public intersection | PASS |
| AC-007 default read sharing off | C/G; migration/privacy | PASS |
| AC-008 independent preferences | D/E; negotiated v2/shared CAS | PASS |
| AC-009 minor privacy | G; server and direct API | PASS |
| AC-010 supervised privacy | H; three participant roles | PASS |
| AC-011 no retroactive enable | E; old-off held request | PASS |
| AC-012 disable removes Read | E/M; generation/reset | PASS |
| AC-013 off/on cannot restore old reads | E/M; old-enabled witness | PASS |
| AC-014 private read/unread preserved | C/G/H; existing regressions | PASS |
| AC-015 duplicate acknowledgements | F; concurrent SQL tests | PASS |
| AC-016 older progress cannot reverse state | F/M; revision/scope tests | PASS |
| AC-017 partial-history gaps | J/N; exact ranges | PASS |
| AC-018 recipient devices | F; durable coverage union | PASS |
| AC-019 sender devices | F; protected room targeting | PASS |
| AC-020 permission withdrawal | I/M; policy generations | PASS |
| AC-021 recovery | K; existing sync v2 | PASS |
| AC-022 delayed response withdrawal | M/O; scope fences | PASS |
| AC-023 no order/timestamp changes | API/PG fingerprints | PASS |
| AC-024 no false unread notifications | C/K; receipt-only recovery | PASS |
| AC-025 lost submission acknowledgement | L; one persisted UUID | PASS |
| AC-026 bounded processing | N; benchmark and query instrumentation | PASS |
| AC-027 accessible responsive status | P; six widths | PASS |
| AC-028 typing/presence independence | P; full existing suites | PASS |
| AC-029 prior recovery/safeguarding | Existing live/recovery/DB suites | PASS |
| AC-030 complete validation | All commands, final 3 and cleanup | PASS |

## 20. Automated test results

The final production build is `GOF1g-U4K1-cvmycfowdo`, compiled with `NEXT_PUBLIC_REALTIME_URL=http://127.0.0.1:3001`. The three complete receipt runs checked the same 336-file manifest, digest `457a64b854133773ae3c192ee3406fc3155a9093797a81ae69437cddbdada7e1`, before and after execution. It is preserved as `runtime-test-receipts-final-manifest.json`.

Legacy test prerequisites were corrected separately, as detailed in section 22. Realtime 17 and HTTP 20 passed under the preserved `runtime-test-foundation-final-manifest.json`, digest `e31b80675731d2f7c2a4415bc613361f8a1f9e1e6ad58be176b7da062346dc93`. The manifest for the complete live/recovery/typing/presence regressions is `ce9dcec30f610374addd5b91aa64a31e47fcaeedb6ac9fb570fe73bb50067b77`.

All three manifests have identical 336-path sets. Independent comparison permits exactly two legacy test differences: the realtime harness's genuine stable-connection prerequisite, then the live harness's pre-existing-draft and natural-quota prerequisites. All 334 other files, including every production module, new receipt test and shared fixture, remain byte-identical. Each phase's executed test source also matches its current hash. Runs retain their actual original manifests and before/after evidence, while the application and three successful receipt executions stay unchanged.

| Command | Final result | Duration |
| --- | --- | ---: |
| `npm test` | 913/913 PASS; no skipped/cancelled tests | 47.346s |
| `npm run lint` | PASS; zero warnings | 51.121s |
| `npm run messaging:typecheck` | PASS | 31.572s |
| `npm run realtime:typecheck` | PASS | 22.002s |
| `npm run realtime:client:typecheck` | PASS | 26.165s |
| `npm run realtime:build` | PASS on unchanged final realtime source | 5.350s |
| `npm run messaging:test:db` | 192/192 PASS | 88.947s |
| `npm run realtime:test:db` | 67/67 PASS | 29.798s |
| `npm run build` | PASS; final build above | 11.757s |
| `npm run messaging:benchmark:receipts` | Eight workloads PASS | 44.992s command |

Database suites ran sequentially against explicit task-only loopback PostgreSQL/PostGIS databases. Most compilation/unit checks ran concurrently, so their timings are observations under shared CPU load. Benchmark measurement ran separately. The last refinement changed one mobile padding class and a browser-only privacy response check; targeted lint/client types and the fresh web build passed, with no further functional client/server change after the 913-unit run. Command/test logs and native exit results are under `dist/ts-rt-011/`. Fresh pre-browser checks found both databases with zero fixture schemas, other connections, public application tables and temporary roles, ports 3000/3001 free and no owned native profiles.

Additional focused evidence includes 19/19 real receipt database cases (including the alternating-author and peer-gap checks), 9/9 authenticated PostgreSQL/Socket.IO isolation checks, and 152/152 client regressions after the archive-cancellation fix. The transport test observes exactly one minimal receipt event at each of two sender sessions and zero at recipient/outsider sessions, with no message/unread event. The corrected focused B check passed on the earlier candidate and again within the first complete browser diagnostic. Baseline was 865/865 units in 29.293s with clean lint. Failed diagnostics and earlier candidate runs are retained separately below. All required final browser executions passed; the complete matrix and independent evidence summary appear below.

The existing browser regression matrix uses the same frozen production build:

| Existing command | Required checks | Result | Duration |
| --- | ---: | --- | ---: |
| `npm run realtime:test:browser` | 17 | [17/17 PASS](../dist/ts-rt-011/final-realtime/result.json) | 51.159s |
| `npm run messaging:test:browser` | 20 | [20/20 PASS](../dist/ts-rt-011/final-http/result.json) | 88.176s |
| `npm run messaging:test:live` | 54 | [54/54 PASS](../dist/ts-rt-011/final-live/result.json) | 505.971s |
| `npm run messaging:test:recovery` | 24 | [24/24 PASS](../dist/ts-rt-011/final-recovery/result.json) | 538.446s |
| `npm run messaging:test:typing` | 19 | [19/19 PASS](../dist/ts-rt-011/final-typing/result.json) | 487.018s |
| `npm run messaging:test:presence` | 19 | [19/19 PASS](../dist/ts-rt-011/final-presence/result.json) | 536.402s |

The [independent final validation summary](../dist/ts-rt-011/final-validation-summary.json) verifies all 201 required browser executions across 169 distinct cases, with zero failed, skipped, cancelled or todo tests. Every phase verifies its actual 336-file manifest before and after, and both disposable databases, application ports and owned native profiles are clean after every suite. The supplemental screenshot fixture passed separately and receives no mandatory-matrix credit.

The [final resource cleanup report](../dist/ts-rt-011/final-resource-cleanup-report.json) records fresh zero-fixture/connection/table/role evidence before stopping only the identified task container on loopback port 64750. Its anonymous volume is absent, ports 3000/3001/64750 are free, all four normal containers remain running and the cached PostGIS image is preserved. No image-prune or broad removal command was used.

## 21. Three consecutive receipt browser execution results

The first complete A–P execution was a diagnostic: 10/16 passed and six failed in 489.844s. It receives no final-streak credit. The preserved run is `dist/ts-rt-011/receipts-diagnostic-run1/`, with its original build/source manifest and matrix summary copied alongside it. Both databases, application listeners and native profiles were clean afterward.

The corrected final candidate uses the same build and 336-file manifest for every complete repetition, with no skipped/disabled tests. Results:

| Complete final receipt run | Result | Test duration | Source and cleanup |
| --- | --- | ---: | --- |
| [Run 1](../dist/ts-rt-011/final-receipts-run1/result.json) | 16/16 PASS | 446.833s | All 336 hashes verified before/after; both databases, listeners and native profiles clean |
| [Run 2](../dist/ts-rt-011/final-receipts-run2/result.json) | 16/16 PASS | 456.174s | All 336 hashes verified before/after; both databases, listeners and native profiles clean |
| [Run 3](../dist/ts-rt-011/final-receipts-run3/result.json) | 16/16 PASS | 458.761s | All 336 hashes verified before/after; both databases, listeners and native profiles clean |

All three required consecutive complete receipt runs passed, giving 48 successful receipt executions. All six existing browser suites also passed, adding 153 successful executions. The harness stopped on each earlier unsuccessful diagnostic, and those executions receive no final-pass credit.

## 22. Failed diagnostic runs and corrections

An early server typecheck encountered an in-progress shared receipt validator's unknown-array narrowing error; the owning implementation narrowed the arrays before use. The server typecheck then passed. A Docker metadata lookup encountered PowerShell quoting of a nested Go-template key; separate read-only JSON metadata queries confirmed the exact task container label/volume/auto-remove without any resource mutation.

The first focused API/privacy/proof run passed 24/25 because an older shared-validator test still classified sync version 2 as unsupported. The first integrated unit run similarly passed 909/910 in 46.937s because a second old client-validator test made the same assumption. Both now positively accept the newly negotiated version 2 and retain the unsupported-version negative using version 3, with all malformed/private-field assertions preserved. That corrected earlier-candidate unit run passed 910/910 in 25.787s; the newer recorded totals appear in section 20.

An initial expanded receipt PostgreSQL run passed 9/10; a new test used the obsolete `unread.total` name instead of the authoritative `unreadMessages`/`unreadConversations` fields. A later expanded run passed 16/17; the quoted mixed-case fixture identifier allowlist omitted `rateLimit`. Both test-only corrections preserved the assertions. The earlier combined scoped run passed 89/89, including all 17 receipt checks then present and the adjusted old privacy/draft/reply/auth/notification fixtures. Later author-minimisation coverage and the complete database totals appear in section 20.

The first benchmark source typecheck found two missing closing braces in a new nested proxy. After that syntax correction, the next check exposed a React test's required-children typing; its owner supplied the correctly typed props. Final messaging types pass. Read-only review also caught the benchmark's deferred conversation-shape requirement before execution; its conversation/participants/initial-body seed is now one transaction. No data-layer failure or successful benchmark is inferred from these source checks.

Before browser execution, review found that a fixed five-minute proof expiry would silently withhold a legitimate read after long study. Session and current permission/consent generations now control validity instead. The original observed witness is retained, with no background renewal or historical disclosure; units exercise long elapsed validity and actual expired-session denial.

The first focused browser B check failed 0/1 in 39.160s before the delivery phase: its setup waited for the selected heading while deliberately holding the initial body response, and the heading/history application waits for that response. The test now clicks the real inbox row and verifies the selected URL before waiting for the held body. All body-application, uncommitted acknowledgement and private-read assertions remain. The corrected focused check passed 1/1 in 20.777s on the unchanged production build. Both executions cleaned every owned database fixture, connection, role, native profile and listener. Further failed executions and their causal corrections are documented below.

A new actual-React regression proved a delivery cancellation bug: a different device's archive metadata signal inside the 350 ms acknowledgement window cancelled already-applied evidence, and the metadata-only refresh did not re-enqueue it. The RED test failed 0/1, then passed 1/1 after the workspace and regression shared the same post-layout enqueue hook. It waits for fresh selected permission and keeps the actual body/evidence without a content reload. The 152-test client regression run passed, followed by the core validation recorded in section 20; the complete final browser matrix subsequently passed.

An immediate post-database cleanup check briefly observed one remaining closing connection. A fresh diagnostic query then found zero connections in both databases and the complete settled verifier passed without any cleanup mutation. Every final browser fixture subsequently passed its fresh zero-resource check, followed by the independent pre-stop verification and guarded task-resource removal.

The first complete 16-case diagnostic passed A/B/C/D/G/I/K/M/N/O and failed E/F/H/J/L/P. It ran against unchanged build `9BR5s9IIF7DjrMkUIrEcF`, with all 336 hashes verified before and after. In particular, N passed with 1,001 distinct message bodies visited across 20 earlier-page loads, at most 300 retained rows, no fabricated unloaded coverage and bounded single-flight acknowledgement requests. M passed its actual client withdrawal barrier before releasing an old Read response. The matrix stopped after this failed suite, without starting the second repetition or old regression suites.

| Case | Confirmed cause and correction | Verification state |
| --- | --- | --- |
| E | A helper selected `sequence::text` and ordered its output alias lexically. Its default projection window ended at 9 in a 22-message fixture even after actual UI Read 22 passed. Qualifying the underlying numeric `message.sequence` fixes the oracle; a tiny read-only ordering query independently proved the distinction. | Corrected focused run and all three complete final runs PASS |
| F | The client threw a 429 error at response headers without consuming/cancelling its body. Passive request lifecycle data showed the 429 still unfinished when the valid Retry-After retry began. The strict maximum-one assertion remains. | Response cleanup regressions, focused run and all three complete final runs PASS |
| H | Settled 844px-high viewport, loaded fonts, no overflow and visible Send still left only 112.75px history at 390px width (96.75 at 320;112.75 at 375). The existing 120px390-width assertion remains. Reclaiming mobile outer/title spacing preserves full content and controls. | Final six-width focused run and all three complete final runs PASS |
| J |65 newly seeded old messages were unread. Jumping to the latest 50 could not cross unloaded earlier unread positions; the existing guard correctly withheld new Read. Setup now genuinely displays and reads the initial history before the older-scroll baseline. No direct cursor shortcut is used. | Corrected focused run and all three complete final runs PASS |
| L | Initial uncertain feedback/draft checks passed. A controlled full snapshot then correctly correlated the committed logical UUID and cleared that draft; the test incorrectly expected its old text afterward. The permitted recovery path now asserts empty draft, accurate Sent, one UUID/POST/commit and no automatic resend. | Corrected focused run and all three complete final runs PASS |
| P | A nested helper inside serialized `page.evaluate` acquired an unavailable esbuild `__name` reference. The geometry calculation is now inlined; no application global or fake browser state is introduced. | Final six-width focused run and all three complete final runs PASS |

An additional focused old-build F/H diagnostic failed both checks in 71.216s and retained failure-safe geometry/screenshots and passive request ordinals/status/timing. For F, request 1 received 429 headers at 21,493.112ms; request 2 began at 23,502.023ms with outstanding statuses `[429,null]`. The 200 finished while the 429 still lacked any terminal event. This confirms response-resource retention rather than an early retry or a third request. Both focused fixtures again cleaned every database/application/native resource. Corrected application validation follows; no failed run is counted toward the final three successes.

The response path now awaits cancellation of an unused non-success response body before returning the original status and Retry-After. It uses the existing 12-second/caller-abort bound, never reads an unbounded error body and never exposes its contents. Two real ReadableStream regressions failed before this change and pass afterward. Mobile outer/title spacing initially reclaimed 24px while retaining desktop spacing, full participant/safeguarding content and control sizes. All 913 unit tests, lint, three type checks and a new production build passed after those corrections.

The next focused six-case run passed E/F/H/J/L and failed P in 166.229s. F now retained exactly one physical acknowledgement at a time: its 429 body terminated 0.647ms after response headers, before the 2019.816ms retry. J preserved the anchor with zero shift, applied a body while genuinely hidden, withheld private/public reading for 1114.889ms and published Read only after visible display. L reconciled the exact committed UUID with an empty draft, one POST/commit and no automatic resend. P reached its real geometry checks after the serialization fix; a maximum-length draft left 117.25px history at 390px, still short of the unchanged 120px requirement.

One further mobile padding-class adjustment reclaimed 8px. The final H/P checks both passed in 61.662s at all six widths: adult long-body/draft history measured 125.25px on 320/375/390px, supervised history 128.75/144.75/144.75px, with no overflow and a visible 44px Send control. All 12 corresponding screenshots were visually reviewed without material layout defects. This refinement changes neither desktop spacing nor content/control sizes.

Preflight review also caught the old presence UI helper parsing a negotiated version 2 response as the legacy three-field DTO. Only the actual UI response check now requires its version 2 header and exact four-field shape, including the unchanged default-off read flag. Headerless GET/PATCH and old presence events retain their original strict checks. Scoped lint/client types passed, followed by the actual old presence B browser case in 23.019s with unrelated-user isolation intact. No application change was needed for this test correction.

The first attempt to stage the final matrix stopped before launching a test because an old companion artifact folder already existed. The guard preserved that evidence; verified literal-path moves archived the old companion and preflight-only staging folder. Fresh cleanup was zero, and the same unchanged build/hash matrix resumed. This staging failure is separate from test failures and does not count as a browser execution or a successful final repetition.

After all three receipt runs passed, the first legacy realtime execution passed 10/17 and failed seven checks in 66.626s (six child failures plus the parent). The initial eight scenarios passed. The first failure was a deliberate-assertion downtime scenario: recovery cleanup timed out with two sockets, producing an AggregateError that correctly retained both the controlled assertion and cleanup failure. The third socket became established 15.771s after the stop, just beyond the unchanged 15s prerequisite. Its saved independent-socket reference was therefore never updated, explaining the subsequent shared-fixture cascade. Observed ticket/session/unread responses were 200 and there were no page errors.

The source/timeline identifies the cause: the unchanged production controller resets accumulated retry backoff only after 10 continuously connected seconds, but the second outage started 16ms after the prior connection upgraded. No production connection-controller, socket or server lifecycle change was found. The standalone test now requires the same three authenticated WebSockets, two independent sessions and a ready listener to remain genuinely healthy for 10 seconds before either deliberate service outage. It uses actual monotonic elapsed time and native browser frames, preserving the 15s recovery budget,150s parent deadline, exact ticket counts, controlled original AssertionError and independent-device checks. No fake clock, forced retry reset or assertion removal is used. Scoped lint/client types pass. The complete corrected realtime run passed 17/17 in 51.159s, with stable cohorts observed for 11.008s and 11.024s, both original recovery deadlines met, and the original controlled AssertionError preserved. Its source checks and all resource-cleanup checks passed.

The preserved receipt and foundation manifests differ only in that standalone realtime test (new SHA-256`0ae535e197f40884b8948c3327e39a07fd7e45c7ca4a73bced318de46fd89f9a`). Failed realtime evidence is archived under `realtime-diagnostic-run1`. A continuation staging guard also stopped before launching any test when its master summary still contained the already-archived failed realtime record. The exact duplicate was preserved as `legacy-continuation-preflight-matrix.json` before the unchanged passing receipt prefix and corrected regression sequence continued.

The first complete live regression passed 51/54 and failed three checks in 434.340s (two child setup failures plus their parent). One held-summary folder scenario attempted to fill a newly composed draft while a deliberately unresolved authority response had correctly made its editor read-only after the existing 750ms grace period. The test now creates its genuinely authorized draft and 7–22 selection first, holds the real summary, changes the filter and only refocuses the same editor without refilling or reselecting. Release must still restore the exact body, caret, focus, selected URL and ordered history under the original assertions.

The second failure occurred before the closure scenario's first selection or closure SQL. Actual detail/history responses were 429 with Retry-After 9; its shared browse window had consumed 181 requests. The fixture now unmounts those Messages workspaces through real Dashboard navigation, waits for their actual unregister checkpoints, and observes both users' real browse windows expiring naturally within the existing 65s readiness bound. It then performs the original closure/reopening scenario unchanged. No quota row, rate limit, production timer, privacy gate or deadline is reset or relaxed. A separate dependency audit found no receipt-projection revision path to normal browse/history work; receipt-only reconciliation retains stable registrations and returns before ordinary data work.

Only `tests/browser/messaging-live-browser.test.ts` changes in this second prerequisite correction (SHA-256`3c35d7149ccec4b9315304ad8caf7a189114260c60fa7c19f7618d82be9289a8`). Scoped lint and both messaging/client type checks pass. The complete corrected live run passed 54/54 in 505.971s, with source and resource checks passing. Both held-summary variants preserved the exact authorized body/caret/focus, and closure/reopening passed on all three devices after observing actual quota expiry (student 175 requests/29s remaining; tutor 49/43s, five inactive workspaces). The original paging phase independently observed its next natural window expiry and passed all 330 bounded forward/back checks. Recovery24, typing19 and presence19 subsequently passed without further source changes. Failed live evidence, its exact original test and manifest are preserved under `live-diagnostic-run1`. Final acceptance checks all three pinned manifests, the exact two approved legacy differences, every current file hash and each phase's unchanged executed test.

## 23. Desktop and mobile screenshots using fictional accounts

The first successful final run archived 21 PNGs from fictional disposable accounts. A separate same-build fixture added the visible mobile Read footer, making 22 images. All 22 headers, actual pixel dimensions and SHA-256 digests are recorded in the [screenshot manifest](../dist/ts-rt-011/screenshots-final.json). Images are local ignored test artifacts, reproducible with the guarded browser commands; they contain no real customer data or credentials.

All 12 adult/supervised width captures and the seven submission/status/privacy captures were visually inspected, followed by both uncertain-submission captures and the supplemental mobile Read footer. No material overlap, horizontal overflow, clipped controls or unreadable safeguarding/draft details was found. The 44px Send control stays visible; status descriptions supplement colour, and incoming/supervised messages expose no prohibited recipient activity. Automated interaction/geometry checks complement this visual review; formal assistive-technology certification is not claimed.

| Width | Adult statuses, maximum Unicode body/draft | Supervised Sent and safeguarding |
| ---: | --- | --- |
| 320 | [Adult320](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/statuses-and-unicode-320.png) | [Supervised320](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/supervised-sent-320.png) |
| 375 | [Adult375](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/statuses-and-unicode-375.png) | [Supervised375](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/supervised-sent-375.png) |
| 390 | [Adult390](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/statuses-and-unicode-390.png) | [Supervised390](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/supervised-sent-390.png) |
| 768 | [Adult768](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/statuses-and-unicode-768.png) | [Supervised768](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/supervised-sent-768.png) |
| 1024 | [Adult1024](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/statuses-and-unicode-1024.png) | [Supervised1024](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/supervised-sent-1024.png) |
| 1440 | [Adult1440](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/statuses-and-unicode-1440.png) | [Supervised1440](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/supervised-sent-1440.png) |

| State | Desktop | Mobile |
| --- | --- | --- |
| Sending, retained draft | [1440px](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/sending-desktop-1440.png) | [390px](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/sending-mobile-390.png) |
| Delivered | [1440px](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/delivered-desktop-1440.png) | [390px long-body footer](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/statuses-and-unicode-390.png) |
| Read | [1440px](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/read-desktop-1440.png) | [390px visible Read footer](../dist/ts-rt-011/supplemental-screenshots/read-mobile-390-visible.png) |
| Independent privacy controls | [Presence off / read on](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/privacy-desktop-1440.png) | [Presence on / read off](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/privacy-mobile-390.png) |
| Unconfirmed response, preserved draft | [1440px](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/unconfirmed-desktop-1440.png) | [390px](../dist/ts-rt-011/final-receipts-run1/artifacts/screenshots/unconfirmed-mobile-390.png) |

The regular mobile Read capture preserves the current history scroll but leaves its footer outside the crop. After the mandatory matrix, a separate same-build fixture genuinely enabled consent, sent and displayed a fictional reply, awaited committed private advancement and the exact outgoing Read projection, then scrolled its footer into view at 390px. Its [sanitized evidence](../dist/ts-rt-011/supplemental-screenshots/read-mobile-390-visible.json) verifies the footer lies inside both history and screen, with no overflow or page errors. This fixture changed no frozen test or application source and receives no mandatory-matrix credit.

## 24. Manual testing instructions

Use an isolated disposable fixture and the installed browser, with migration 014, the [documented narrow grants](realtime.md#database-permissions) and a web production build compiled for the fixture's realtime origin. Reserve web/realtime ports and keep the normal database/environment unchanged. The automated fixture creates fictional accounts through supported authentication and removes its schema afterward; do not copy its credentials, proofs or raw network responses into handover material.

1. Sign in as an eligible adult student and tutor in independent profiles. Keep the student disconnected, send a tutor reply and verify Sending then one persisted Sent bubble.
2. Connect the student on Dashboard without opening the conversation; it stays Sent. Open actual full history behind the existing inert modal; once applied/acknowledged the sender sees Delivered. Dismiss the modal and display the latest messages. With default sharing off, private unread clears while the sender remains Delivered.
3. Open Account → Privacy, enable **Send read receipts** and confirm **Show when I'm online** retains its own saved value. Read a new reply; only the new witnessed advancement becomes Read. Earlier privately read messages must remain unshared.
4. Disable, then re-enable sharing; old Read does not return. Hold an old read/projection response across that change and confirm it cannot restore withdrawn activity. Block/unblock and close/restore the direct arrangement; historical read access follows the existing policy while public receipt authority is retired.
5. Repeat with two sender and two recipient sessions. Duplicate acknowledgements must not add rows, revisions or journal positions. Disconnect a sender and interrupt only LISTEN delivery; recovery must converge without body duplication, extra unread activity or inbox reordering.
6. Open an under-18/supervised conversation as tutor, student and guardian. Outgoing persisted messages show Sent; participant delivery/read metadata remains absent, private unread still works, and direct opt-in attempts are denied.
7. In long history, load older pages and retain the anchor while new replies arrive. Loaded content may become Delivered; unseen/hidden/noncontiguous content must not become Read. Retrieve recent 950–1000 without claiming 1–949, then load earlier pages explicitly.
8. Interrupt a committed send response. Verify unconfirmed feedback, preserved original logical UUID/draft and no automatic resend. Explicit retry or exact own-message recovery reconciles one stored message. Switch accounts with a held receipt response and verify all old private state stays absent.
9. At 320/375/390/768/1024/1440 px, use keyboard and real touch input to check concise status labels, single/double ticks, long Unicode/subject/draft wrapping, preserved caret/anchor, and concurrent typing/presence. No precise recipient timestamp or per-message live announcement should appear.

## 25. Railway deployment requirements

No deployment is performed by this task. Apply additive 014 after 013 using the existing migration runner, retaining read-sharing defaults false and historical messages without backfill. Use the existing schema/role names with the exact [database permission instructions](realtime.md#database-permissions).

| Principal | Additional 014 requirement |
| --- | --- |
| Realtime | SELECT `account_presence_preference.sendReadReceipts`, `conversation.receiptPolicyGeneration`, and receipt `conversationId,identityId,policyGeneration,deliveredRanges`; no receipt writes/read ranges/private disclosure generation |
| Restricted web | Preference SELECT/INSERT/UPDATE; receipt SELECT/INSERT/UPDATE; conversation receipt policy/revision reads/updates alongside existing conversation rights |
| Restricted web functions | EXECUTE `messaging_receipt_range_count(int8multirange)`, `messaging_append_sync_change_kind(text,text[],uuid,text)`, `messaging_append_receipt_sync_change(text,text[],uuid)`; preserve the existing three-argument wrapper/trigger grants |
| Existing web recovery | State SELECT/INSERT/UPDATE and journal SELECT/INSERT/DELETE; journal UPDATE/state DELETE remain unnecessary |

These new EXECUTE grants are needed when PUBLIC/default function execution has been revoked. Functions remain invoker-rights with a fixed `pg_catalog` search path. Real PostgreSQL tests use a restricted principal rather than inferring grants from an owner connection.

For a restricted writer with revoked default EXECUTE, coordinate migration 014 and the new helper grants as one rollout step, pausing writes until both are installed if they cannot share an operator-controlled transaction. The preserved three-argument recovery wrapper already calls the new helper, including for older web binaries.

Deploy migration/grants first, compatible realtime second, then verify `/ready` and `listener_subscribed` before updated web. Readiness checks enabled receipt-policy/preference triggers and the narrow columns without selecting protected bodies. Preserve the existing stable web auth secret used to derive proof signatures, exact origins, compiled public realtime URL and one realtime replica. No additional service, variable, dependency or infrastructure is required. Verify default-off/private reads, new opt-in only, withdrawal and restricted-account denial with approved test accounts before normal rollout.

Rolling compatibility is explicit: headerless privacy remains the exact old three-field DTO/presence-only PATCH; own presence events are unchanged; headerless sync stays v1, while v2 receives receipt-only invalidations. Older clients do not create new public read evidence and cannot manufacture delivery. Updated clients need the compatible web API; unknown optional metadata remains Sent. The existing canonical message/private-read path remains authoritative.

## 26. Rollback procedure

Roll back application binaries while retaining additive 014, its grants, saved independent preferences, consent/policy generations and all message/private-read/recovery data. Do not run a destructive down migration, reset accounts/preferences, drop receipt history or backfill from private cursors. Legacy default privacy and sync contracts remain available during mixed operation. Older realtime binaries do not route the new optional receipt events; updated clients require a compatible web API and should be rolled back with it when necessary. Keep the existing recovery cleanup process/grants and verify auth, ordinary messaging, unread and `/ready` after binary rollback. Additive columns do not require previous binaries to select them.

## 27. Outstanding risks and limitations

A recipient acknowledgement confirms the client's report of applied authorised content, not proof of human attention or understanding. Delivery can remain Sent until the relevant full conversation content is retrieved; no histories are downloaded merely to manufacture receipts. Compact fragment limits conservatively withhold new disjoint optional evidence rather than claiming missing coverage. Local automated verification and estimated traffic do not establish Railway capacity or formal assistive-technology certification. All 30 material acceptance criteria passed local verification; production rollout and capacity validation remain separate operational work.

## 28. Recommendation on readiness for TS-RT-012

TS-RT-011 is ready for review and separately scoped TS-RT-012 planning: implementation, all 30 acceptance criteria, required validation, screenshots, benchmarks and disposable-resource cleanup are complete. A production rollout still needs the documented migration/grant ordering and operational checks under separate authorisation. TS-RT-012 is not implemented.
