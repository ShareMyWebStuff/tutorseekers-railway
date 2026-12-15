# TS-RT-007B corrective implementation report

This report covers CR-004 against clean baseline `40a45a9`. Final validation results and operational limits are recorded below. No production database, deployment, `.env`, dependency or lockfile is changed.

The final tested Next.js production `.next/BUILD_ID` is `pREi6zijkJiI2y6MVtKPd`.

## 1. Executive summary

Retained reply drafts now follow authoritative read permission independently of the selected conversation, inbox search, folder, archive or pagination window. Complete read-access loss permanently erases the affected draft and submission metadata. Readable reply-only restrictions preserve drafts. Unverified drafts remain in memory but cannot be displayed or submitted until current access is confirmed.

## 2. Root cause of CR-004

The former bounded draft map retained unselected entries without participating in permission reconciliation. Revoking A while B was selected could remove A's inbox row without erasing A's draft; restoring access and reopening A exposed the old draft. Existing selected-conversation cleanup did not cover retained drafts outside the rendered inbox. Current readability alone also cannot distinguish uninterrupted permission from a revoke/restore sequence missed during disconnection.

## 3. Implemented solution

A focused draft-state module owns at most 20 session/account-scoped entries and their generation, body, submission fingerprint and client UUID. Permission invalidations quarantine affected retained entries immediately. The existing realtime coordinator issues bounded minimal batches, using its existing coalescing, cancellation, retry and recovery lifecycle. Authoritative denial or a changed durable generation erases the complete affected entry. Per-entry revisions fence old responses, recreation and late submission completions. A separate selected-access gate also prevents new composition while selected read permission is unknown. The existing UI is retained, with a read-only empty editor and neutral checking status during verification.

## 4. Files created and modified

The final Git inventory and report were compared after the caret correction:40 paths, with no differences. Each path below has one purpose; generated screenshots and benchmark artifacts remain ignored.

Created:

- `db/migrations/011_messaging_read_access_generations.sql` — durable participant generation, targeted tracking/ownership triggers and the draft-access rate action.
- `docs/ts-rt-007b-handover.md` — this report and acceptance/operational evidence.
- `src/app/api/messaging/draft-access/route.ts` — authenticated route wrapper.
- `src/lib/messaging/client/draft-access-revalidation.ts` — retained-ID batching owned by the existing coordinator.
- `src/lib/messaging/client/draft-selection.ts` — preserve the original same-editor selection across overlapping quarantines.
- `src/lib/messaging/client/draft-state.ts` — bounded memory-only draft lifecycle and stale-response/submission fences.
- `src/lib/messaging/client/selected-draft-access-gate.ts` — selected-editor permission revision gate.
- `tests/integration/messaging-draft-access.test.ts` — real PostgreSQL generations, policy parity, batch access, upgrade and readiness coverage.
- `tests/messaging-draft-access-api.test.ts` — canonical-policy parity, minimal client transport, strict-response and retry contracts.
- `tests/messaging-draft-revalidation.test.ts` — pure store/coordinator revalidation races and temporary recovery.
- `tests/messaging-draft-selection.test.ts` — DOM overlap, focus/navigation and discarded-selection regressions.
- `tests/messaging-drafts.test.ts` — real React draft retention, erasure, generation, metadata and bounded 20 regressions.
- `tests/messaging-selected-draft-access-gate.test.ts` — selected pending revision and stale-release checks.

Modified:

- `README.md` — corrective behavior, report link and migration prerequisites.
- `benchmarks/messaging.ts` — aggregate maximum-20 batch-access and targeted generation-UPDATE query-plan measurements.
- `docs/messaging.md` — draft rules, minimal API, rates and privacy/recovery behavior.
- `docs/realtime.md` — coordinator integration, durable generation, readiness and deployment order.
- `realtime/src/database.ts` — catalog-only generation/trigger readiness requirements.
- `shared/messaging.ts` — authorized generation and minimal draft-access response types.
- `src/app/messages/messages-workspace.tsx` — draft lifecycle integration and editor selection/focus preservation.
- `src/components/messaging/reply-composer.tsx` — read-only pending editor, disabled send and neutral status.
- `src/hooks/messaging/use-conversation.ts` — authoritative generation propagation.
- `src/hooks/messaging/use-message-drafts.ts` — React ownership of the pure bounded store.
- `src/hooks/messaging/use-messaging-realtime.ts` — quarantine/revalidation within the existing coordinator.
- `src/lib/messaging/api.ts` — bounded authenticated endpoint and independent rate action.
- `src/lib/messaging/client/api.ts` — minimal batch transport and strict response validation.
- `src/lib/messaging/client/messaging-realtime-controller.ts` — scheduled finite draft work ahead of ordinary reconciliation.
- `src/lib/messaging/views.ts` — one set-based parameterized read-policy batch and generation projection.
- `tests/browser/messaging-live-browser.test.ts` — exact reproduction and independent retained-draft live regressions; original 36 coverage retained.
- `tests/browser/realtime-browser.test.ts` — migration 011 fixture prerequisite; original 15 behavior retained.
- `tests/integration/messaging-reply-permissions.test.ts` — current readiness migration compatibility.
- `tests/integration/realtime-auth.test.ts` — migration 011 readiness fixture compatibility.
- `tests/integration/realtime-notifications.test.ts` — migration 011 readiness fixture compatibility.
- `tests/messaging-api-guards.test.ts` — endpoint guard and required-generation fixture compatibility; real authorization also covered by database tests.
- `tests/messaging-client.test.ts` — required-generation fixture compatibility.
- `tests/messaging-history-live.test.ts` — required generation fixture compatibility.
- `tests/messaging-history.test.ts` — required generation fixture compatibility.
- `tests/messaging-live-client.test.ts` — retained-draft/selected pending integration and existing fixture compatibility.
- `tests/messaging-pagination.test.ts` — required generation fixture compatibility.
- `tests/messaging-realtime-controller.test.ts` — bounded scheduled draft work and retry ordering.

## 5. Identifying draft-bearing conversations

The active memory store enumerates only its retained conversation UUIDs, bounded to 20. It does not scan the inbox, all account conversations, histories or DOM nodes to discover drafts. Selected and unselected, archived, filtered-out and evicted-window entries use the same lifecycle. Leaving Messages, sign-out, identity change or disposal erases the store and invalidates outstanding work. Bodies are never persisted or synchronized between devices.

## 6. Read-access loss versus reply-only restrictions

The batch uses the same central SQL read policy as authorized conversation reads. An inaccessible, missing or unrelated UUID returns the same `canRead:false, readAccessGeneration:null` shape. Read denial erases the affected draft; a readable changed generation also erases it because an intervening revocation occurred. Direct block and active/closed status transitions can set `canReply:false` while history remains readable; those transitions retain the read generation and preserve draft state without auto-submission. No block reason or safeguarding detail is returned.

## 7. Temporary failure and recovery

Quarantine masks the draft and makes the mounted editor read-only, with **Checking draft access…** and disabled **Send reply**. Network, timeout, abort, 429 and 5xx failures do not imply denial and do not delete the retained body or retry metadata. Existing finite coordinator retries honor `Retry-After`; a fresh matching-generation response restores authorized content and caret. No new polling loop or independent scheduler is introduced. Exhausted temporary work remains hidden until a later existing recovery/invalidation succeeds; the existing **Refresh messages** and **Refresh conversation** controls also retry pending access verification.

## 8. Rapid restoration and stale responses

Migration 011 records a nonnegative bigint generation per participant. Targeted transactional triggers advance it when the canonical policy denies affected read access; restoration does not undo it. The next authoritative revalidation detects loss even if both NOTIFY signals were missed while offline. A batch successful before revocation cannot unhide an entry after a newer quarantine or denial because entry verification/recreation revisions differ. A fresh selected detail's generation synchronously masks an obsolete draft before effects run. Erasure clears body, fingerprint, UUID, generation and restoration state, including the captured internal entry object.

## 9. Avoiding unnecessary requests

Relevant access signals and reconnects enqueue affected retained IDs in the existing coalescer. Batches contain at most 20 unique UUIDs and one set-based SQL query; no histories, bodies, subjects or participants are retrieved for validation. One draft check is active per coordinator, retries are finite and newer work survives an older failure. Ordinary incoming messages/read positions, inbox search, scrolling and pagination do not bulk-validate retained drafts. The independent 180/member/minute draft action does not consume ordinary browsing capacity. The actual 20-draft browser measurement recorded one access-event request, maximum batch 20, maximum concurrency one and zero requests for the following ordinary search/message/scroll cycle; payloads remained minimal. Its final strengthened check waits for the encoded-search HTTP 200 and then an incoming-history reconciliation before checking for churn. Aggregate evidence is in ignored `dist/messaging-live-browser/draft-access.json`.

A guarded 1,000-member/10,000-conversation/100,000-message run measured the exact maximum 20 batch projection at 1.558 ms SQL execution (8.900 ms planning), with end-to-end samples 19.875/19.200/19.108 ms. It used indexed identity/membership/conversation/user/profile/block lookups with no executed sequential scan and no message/content query. The exact installed 011 update affected 50 memberships across 25 related conversations at 9.774 ms execution (18.165 ms planning); it used indexed membership scope and policy lookups, with a planner-selected scan of the 1,000-row user table. Existing participant guards performed bounded message-existence checks for nonzero read cursors, without retrieving history/body. These are shared-load synthetic observations: the independent fallback browser suite overlapped in a separate schema. They establish neither idle-host latency, production capacity nor an SLA. Only sanitized aggregates/plans are retained under ignored `dist/messaging-benchmark/results.json`.

## 10. Migration and API changes

Apply new additive `011_messaging_read_access_generations.sql` before updated web/realtime binaries. It adds participant `readAccessGeneration bigint NOT NULL DEFAULT 0`, targeted generation triggers, two immutable ownership guards and the eighth existing rate-table action. It stores no draft content or event history, changes no existing policy and preserves prior migrations. Current authorized detail/summary DTOs require the generation as an exact decimal string.

`POST /api/messaging/draft-access` accepts exactly `{conversationIds:string[]}` with at most 20 validated/deduplicated UUIDs. The authenticated server session determines the actor. The no-store response contains only `{items:[{conversationId, canRead, readAccessGeneration}]}`. Missing/inaccessible identifiers are uniformly false/null. Existing origin, JSON/body-size, session-mismatch, generic-error and rate guards apply. No socket contract, environment variable or realtime SELECT grant changes.

Readiness checks column metadata, seven generation triggers and two ownership guards. Actual PostgreSQL tests applied 011 on clean fixtures and upgraded populated 010 fixtures, comparing conversations, messages, participant membership/read cursors/archives, blocks and guardian links before/after without changes. Readiness failed before installation and whenever each required trigger/guard was disabled, then recovered after re-enabling it. Future read-policy changes require an additive migration updating the canonical tracking-policy snapshot plus parity tests. Retain 011 for binary rollback; removing it requires compatible older binaries and a reviewed forward migration, because current readiness intentionally fails without it. Never reset data or edit applied migrations.

## 11. Acceptance criteria evidence

| Criterion | Implementation and evidence | Result |
| --- | --- | --- |
| AC-001 unselected A loss | Mandatory actual browser reproduction; independent batch covers retained A. | PASS (final live and focused GREEN) |
| AC-002 restored A empty | Mandatory test waits for editable restored A before checking empty content. | PASS (final live and focused GREEN) |
| AC-003 only affected among 3 | Pure store regression; live archived/search A plus unaffected B/C. | PASS |
| AC-004 selected loss | Existing selected denial/hidden-DOM browser checks preserved; pending gate and store clearing. | PASS |
| AC-005 reply-only block | Stable generation/current read policy; live unselected direct-block case. | PASS |
| AC-006 unblock/noauto | Live original and new reply-only restore/no-message checks. | PASS |
| AC-007 closure/reopen | Live current-generation/history/draft/noauto checks. | PASS |
| AC-008 search | Live search excludes A during denial; B search/selection/caret preserved. | PASS |
| AC-009 folders | Live All/Unread/Archived switching retains authorized drafts. | PASS |
| AC-010 outside 300 | Independent 330-conversation fixture proves off-window draft validation/purge; original strict 330 paging case retained. | PASS |
| AC-011 archived | Archived retained A receives batch denial and returns empty. | PASS |
| AC-012 supervised | Guardian unselected supervised revocation/restoration with unrelated enquiry intact. | PASS |
| AC-013 transient | Actual failed batch plus held real recovery response; masked read-only editor/no POST/caret restoration. | PASS |
| AC-014 independent devices | Two real same-account contexts retain different local bodies and erase their own A. | PASS |
| AC-015 logout/account switch | Actual held sign-out clears DOM/store, unrelated login gets uniform denied batch. | PASS |
| AC-016 delayed success | Actual held authorized batch released after newer selected 404 denial. | PASS |
| AC-017 bounded 20 | Store/API/SQL limits plus real 20-draft minimal single-flight batch and no ordinary-activity churn. | PASS |
| AC-018 unaffected B | Mandatory actual browser URL/body/focus/selection preservation. | PASS (final live and focused GREEN) |
| AC-019 rapid/offline | Durable generation SQL plus held-before-query and disconnected browser revoke/restore. | PASS |
| AC-020 complete metadata purge | Store erasure tests and aborted legitimate send; retyped identical body must receive a new client UUID. | PASS |

## 12. Automated validation results

The comparable final result is **878 passing checks**, against baseline 803: 673 standard + 128 messaging DB + 30 realtime DB + 47 live. That adds 49 standard, 15 messaging DB and 11 live reported checks, for 75 additional checks. Focused suites overlap standard counts; fallback 20 and realtime browser 15 are separate.

| Check | Existing/new coverage and actual result |
| --- | --- |
| Baseline mandatory reproduction | **RED**, 1 failed, 0 passed/skipped/cancelled; 16.447 s total on the baseline production build. Expected restored-draft assertion failed. |
| Mandatory correction | **GREEN**, 1/1 passed, 0 failed/skipped/cancelled; 14.677 s total on the preceding production build before the caret correction. |
| Messaging TypeScript | PASS after browser additions. |
| Browser scoped ESLint | PASS after browser additions. |
| `npm test` | PASS 673/673, including 49 new standard regressions; no failures/cancellations/skips. |
| `npm run messaging:test:db` | PASS 128/128, including 15 new generation/batch/migration regressions; no failures/cancellations/skips. |
| `npm run realtime:test:db` | PASS 30/30 existing real PostgreSQL regressions. |
| Full lint, messaging/realtime/client TypeScript | PASS on the frozen implementation. |
| Realtime build and production Next.js build | PASS; the final production build includes the draft-access route, coordinator/editor fixes and overlapping-caret guard. |
| HTTP fallback browser | PASS 20/20 on the preceding production build; 66.368 s, 0 failed/cancelled/skipped. |
| Realtime browser lifecycle | PASS 15/15 on the preceding production build; 22.513 s, 0 failed/cancelled/skipped, including strict polling fallback. |
| Shared-load messaging benchmark | PASS 1,000 members/10,000 conversations/100,000 messages, maximum 20 batch and targeted generation plans; functional fallback browser activity overlapped. |
| Initial full live browser | Interrupted for the separately reproduced caret correction after 25 child results: 24 passed, 1 reconnect failure with buffered assertion detail unavailable. Its cause remained unconfirmed. No full-suite PASS is claimed. |
| Complete diagnostic live run | 41 passed/6 failed of 47 in 206.871 s (4 child failures plus 2 failed parents), 0 cancelled/skipped. Reconnect checked during a required masked/read-only pending state; the old denied-send setup tried to submit after pending access had disabled Send. Off-window restoration checked B before the new event's trailing batch. The 20-draft case timed out on its 15th selection after prior group traffic; the precise cause was not captured and no rate-limit diagnosis is claimed. |
| Isolated bounded 20 correction | PASS 1/1 in 17.976 s; 52 HTTP 200 responses, 0 failed/cancelled/skipped. Real 20-draft minimal batch/single-flight/noordinary-churn assertions retained. |
| Second complete diagnostic | 45 passed/2 failed of 47 in 201.995 s (one child and its parent), 0 cancelled/skipped. All new draft cases, reconnect, off-window and bounded 20 passed. The remaining denied-send assertion sampled the visible but still masked editor after unblock; exact body restoration now waits for verified editability. |
| Third complete diagnostic | 45 passed/2 failed of 47 in 208.996 s (off-window child and its parent), 0 cancelled/skipped. Every original child, mandatory reproduction, seven requested scenarios and bounded 20 passed. The remaining failure was a pagination advancement timeout with one aggregate HTTP 429 observed in the shared parent; quota coupling is plausible but not definitively established. The additional off-window test now owns a fresh fixture, preserving all checks and production limits. |
| Isolated off-window correction | PASS 1/1 in 30.529 s; 42 HTTP 200 responses, 0 failed/cancelled/skipped. Original 330 case and all draft/bounded-window assertions retained. |
| Final full live browser | **PASS 47/47**, 207.803 s on the final production build, 0 failed/cancelled/skipped. Preserved 36 plus 11 additional reported checks. |
| Final strengthened search boundary | **PASS 1/1**, 29.995 s on the same production build, 55 HTTP 200 responses and 0 failed/cancelled/skipped. Following the full run, this test-only strengthening waits for actual search response and incoming-history reconciliation; no application rebuild or repeated full suite was required. |

All browser fixtures use actual production Next.js, real authenticated sessions, PostgreSQL notifications and Socket.IO with fictional local accounts. API-response interception delays or aborts actual responses for deterministic races; it does not manufacture permission decisions. Credentials and response bodies remain in memory. Artifacts contain counters/booleans and fictional screenshots only. No private network trace, cookie, ticket, draft body or client UUID is logged.

The preserved burst artifact records ordered, duplicate-free 10/25-message convergence with one history and one summary request each, and a three-conversation burst with three summaries and zero unselected-history requests. The original 330-row pagination artifact confirms 330 reached forward, backward and after live promotion, at most 300 rendered rows, zero duplicates/holes and 0 px anchor drift. These are local functional observations, not latency guarantees. Fictional visual evidence remains under ignored `dist/messaging-live-browser/screenshots/`, including `draft-access-pending-desktop.png`, five responsive conversation widths, five-width zero/positive/99+ headers and the prior corrective/guardian/older-history captures. The pending desktop and 390 px conversation/read-only images were visually inspected: the checking status, editor, history and controls remain readable without overlap.

The preserved reconnect body/focus/caret assertions now wait for authoritative editor recovery, rather than treating required pending masking as lost text. The restoration audit checks editability and exact expected body in one DOM snapshot, including empty-after-denial checks so masked text cannot create a false PASS. Ordinary incoming-message timing assertions remain unchanged. The denied-send race starts a legitimate UI POST and holds it before actual server authorization, then commits the block and releases the request to the real 404/NOT_AVAILABLE response; its one-POST/history/draft/noautomatic-retry assertions remain. Off-window restoration waits for its actual trailing permission batch. The high-volume 20-draft check has its own random schema/sessions and waits for fixture creation notifications before retention/measurement, retaining the original limits without increasing production rate allowances.

## 13. Original reproduction evidence

The focused exact-name command runs the required A→B→revoke A→restore A sequence without reloading. On clean `40a45a9` it failed specifically because A's restored editor contained the retained draft; all prior 404, B selection/body/focus/caret assertions completed. It passed in the preceding production build and again within the final 47-case run (11.152 s), including verified editable-empty A after restoration, unchanged B and unchanged persisted message counts/no browser POST. No reload or manufactured permission response is used.

## 14. Risks, limitations and cleanup

Drafts are intentionally memory-only and bounded to 20; page refresh, leaving Messages and eviction can discard unsent text. During unresolved verification the body remains hidden until a later successful existing recovery, rather than allowing an unverified submission. Durable generation detects revocations after 011 is installed; it is not historical event replay. Future policy/trigger parity must be maintained. Local query timings cannot establish production capacity.

Final cleanup was verified in both explicitly named disposable databases: 0 fixture schemas, 0 other connections and 0 public application tables, excluding extension-owned objects. All owned browser/web/realtime processes and tool sessions were collected. The exact task container `tutorseekers-rt007b-37d03e` was verified as `postgis/postgis:17-3.7`, automatically removed on stop and bound only to loopback port 64644. Stop succeeded, the exact-name container listing is empty, and ports 3000/3001/64644 have 0 listeners. Final full ESLint and Git whitespace checks passed. No production cleanup or deployment occurred; the 40-file correction remains local and uncommitted on baseline `40a45a9`. Existing migrations, package/lockfiles, `.env` and `AGENTS.md` are unchanged.

## 15. Railway deployment and configuration

No Railway service, variable, dependency, grant expansion or auth redesign is required. Use the normal migration principal to apply all pending migrations through 011 before deploying web/realtime. Confirm current narrow realtime grants and `/ready`, then verify the updated application with authorized accounts. Keep the additive migration on rollback unless a separately reviewed compatible forward migration is necessary. This report does not claim any production migration or deployment was performed.

## 16. Manual verification with two accounts

Use fictional eligible Student Alex and Tutor Rowan in independent browser profiles from the guarded local fixture. As Alex, write distinct unsent multiline drafts in A and B, leaving B selected with text selected. Through the existing trusted test/admin fixture revoke A's complete read access. Verify A becomes unavailable while B's URL, body, focus/caret, search and folder stay intact. Restore A and reopen it: the editor must be empty. Reopen B: its draft must remain. Repeat with A archived or outside the inbox window. As Rowan, block/unblock Alex or close/reopen A using the trusted fixture: authorized history/draft must remain readable, and no restoration may submit the draft. Use offline mode during revoke/restore, then reconnect and verify A starts empty. A pending permission check must show the neutral checking status with no exposed body and disabled send. Do not share private drafts, cookies or credentials in evidence.

## 17. Readiness recommendation

Ready for the next realtime messaging ticket, subject to the documented migration 011→realtime→web deployment order and policy-parity maintenance requirement. All 20 acceptance criteria have supporting implementation and passing test evidence, the original defect has RED/GREEN proof, the preserved and new live regressions pass, and disposable resources are removed. This is readiness for further development and review; no production migration, deployment, commit or push has been performed.
