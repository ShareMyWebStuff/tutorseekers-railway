# TS-RT-007C implementation report

This corrective report covers clean baseline `3ba09dd`. Final validation, cleanup and explicit investigation limits are recorded below. No production database, deployment, historical migration, environment, dependency or lockfile is changed.

The final production `.next/BUILD_ID` used for browser validation is `_IjK_qi2BFRmfXbs2rovH`.

## 1. Executive summary

CR-005 is corrected within the existing messaging coordinator: draft permission work and conversation reconciliation have independent operation ownership and retry deadlines. A slow, unavailable or rate-limited draft endpoint cannot hold an otherwise eligible selected conversation check. Confirmed denial retains the existing permanent cleanup; temporary own-access uncertainty protects private DOM while preserving authorized data in memory. CR-006 is investigated separately, with reliable failure cleanup and bounded diagnostics added to the real browser harness.

## 2. Root cause of CR-005

The former controller awaited draft validation before workspace/selected work and used one active request and retry deadline for both. Draft 429/503, a hanging promise or retry backoff therefore held still-required conversation checks. Simply reversing the order would not address a draft request already in flight. Server authorization remained correct; delayed client revalidation could retain restricted history.

## 3. Request scheduling correction

One coordinator retains two fixed lanes and one shared wake timer. The conversation lane handles selected metadata/history and bounded workspace/other-summary work; the draft lane validates at most 20 retained identifiers. When both are due, conversation work starts first, and neither callback awaits the other. Existing selected priority, ID deduplication, eight-summary batches, 100-ID collapse, bounded history fetching and account/selection ownership guards remain.

## 4. Independent retry deadlines

Each lane owns its active controller, first-dirty time, last-start time and retry deadline. Both retain 150 ms coalescing, 750 ms maximum coalescing wait and one-second minimum start spacing. Temporary failures allow up to three retries after the initial attempt with 1/2/4-second backoff and applicable `Retry-After`. A successful browse callback cannot reset a draft deadline, or vice versa. The existing API client still enforces its shared per-action buckets; changing lanes does not bypass browse, draft, send or unread rate limits.

## 5. Bounded concurrency

At most one conversation-owned callback and one draft-owned callback run simultaneously: two coordinator callbacks, one wake timer and no timer per conversation. A new invalidation coalesces into pending work rather than duplicating an active equivalent request. Existing inbox-list and unread providers each retain their own single-flight scope; the coordinator bound is not a whole-application HTTP/TCP limit. Browser measurements below explicitly count tracked draft/selected-summary requests from start until response headers or transport failure. Deterministic controller tests verify the stronger owned-callback/cancellation bound.

## 6. Hanging draft requests

The existing HTTP timeout remains 12 seconds. A hanging draft response occupies only the draft lane; selected checks proceed through the other lane. On timeout the draft operation releases ownership and follows finite recovery. Old response tokens retain their API/account/entry revisions and cannot apply after cancellation, denial or recreation. The live regression holds an actual authorized response, revokes selected access, requires authoritative cleanup before releasing it, observes the real timeout/retry, then releases the obsolete response and verifies no restoration.

## 7. Access revocation takes priority

Relevant selected-access invalidation immediately protects the draft and schedules the conversation check independently. An authoritative denied summary clears displayed history, private preview, draft/submission metadata and selected URL, and retains **This conversation is no longer available.** If the own selected-access check fails temporarily or remains unresolved for 750 ms, history bodies, header details and the selected preview leave the DOM behind **Checking conversation access…**. Authorized state, history reading position and draft selection remain in memory. Current successful authorization restores them; ordinary message events and unrelated targeted events do not introduce this protection state.

## 8. Stale-response protection

Existing account/API scope, selection revisions, access versions, draft verification tokens and durable read-access generations remain authoritative. Older completions cannot restore a denied conversation or populate a different selected thread. Each lane retains newer pending work when an older attempt fails, exhausts or aborts. Stopping the controller cancels both owners and its timer; logout/account change invalidates all previous work. Confirmed draft denial also retains the existing cleanup without waiting for a second endpoint.

## 9. CR-006 findings and evidence

The independently reported first offline failure was not reproduced in the aligned local baseline. Comparing `40a45a9` and `3ba09dd` found no realtime client/controller/provider production change; the standalone browser diff added only migration 011 fixture readiness. This does not establish that the historical failure was impossible or resolved by TS-RT-007B.

On Edge 159.0.4402.55, an isolated native network probe with two pages, raw WebSockets and no auth/database delivered offline events and `navigator.onLine=false`, blocked two HTTP checks and closed both server-side WebSockets in 16 ms. This is evidence for that environment, not a guarantee for every browser emulation implementation.

One investigation run used reversed fixture hostnames relative to the compiled public realtime origin and produced 10 passes/5 failures. Its polling/cookie-isolation failures were invalid setup; the original offline case passed. It is disclosed and excluded from production root-cause conclusions. The documented aligned `localhost` web / `127.0.0.1` realtime baseline passed all 15 cases in 22.39 s, including native offline events in both tabs, three recovered sockets and two fresh tickets. The original independent offline failure remains unconfirmed, rather than being attributed to a new production defect.

On the final production bundle, the corrected standalone suite passed all 16 cases in three consecutive executions: 27.442, 28.128 and 28.898 seconds. The original offline transition passed in 1.471, 1.749 and 1.809 seconds, with all three pre-offline transports recorded as WebSocket each time. Native events, fresh tickets, polling fallback, privacy and account/session isolation all passed. This establishes repeated local stability, not the cause of the earlier independent failure.

## 10. Browser lifecycle corrections

The confirmed harness gap was missing `finally` restoration: an assertion while offline or during service downtime could leave shared sequential state broken and create misleading downstream failures. The corrected helper restores network state; service downtime also restores the service in `finally`. The new regression passed in all three final runs: it deliberately throws the exact offline assertion, then proves native online recovery, real authenticated HTTP 200, three sockets and exactly two fresh tickets. Existing authentication, polling, cookie isolation, lifecycle assertions and timeouts remain. A compiled-public-origin preflight rejects the demonstrated hostname mismatch, and sanitized counts/transports/reasons/timestamps aid diagnosis. No production lifecycle code or authentication rule changes for CR-006.

## 11. Files and purpose

The final Git inventory and report were compared: 14 changed/new paths, with no differences. Generated artifacts and credentials are excluded.

- `README.md` — corrective behavior and report link.
- `docs/messaging.md` — lane/retry bounds, history protection and recovery rules.
- `docs/realtime.md` — independent operation ownership and unchanged infrastructure requirements.
- `docs/ts-rt-007c-handover.md` — this report, evidence and operational handover.
- `src/app/messages/messages-workspace.tsx` — protected header/preview/history integration and blocked reads/archive during own-access uncertainty.
- `src/components/messaging/message-history.tsx` — remove private DOM while retaining history state/reading position and accessible status.
- `src/hooks/messaging/use-messaging-realtime.ts` — own-check pending/protection/recovery integration without ordinary-event masking.
- `src/lib/messaging/client/messaging-realtime-controller.ts` — two independent owners, per-lane retry and shared wake timer.
- `src/lib/messaging/client/selected-draft-access-gate.ts` — bounded own-access protection grace and revision fencing.
- `tests/browser/messaging-live-browser.test.ts` — actual 429 reproduction and hanging/503/incoming/selection/device/exhaustion regressions, preserving prior coverage.
- `tests/browser/realtime-browser.test.ts` — CR-006 diagnostics, origin preflight, network/service cleanup and deliberate-failure recovery.
- `tests/messaging-access-protection.test.ts` — focused private-DOM protection, recovery and reading-state regressions.
- `tests/messaging-live-client.test.ts` — real React own-access integration, cancellation and state preservation.
- `tests/messaging-realtime-controller.test.ts` — deterministic independent scheduling, retry, concurrency and disposal regressions.

## 12. Regression tests introduced

Controller tests cover 15-second draft backoff with independent selected work, hanging draft promises, 503/timeout, per-action deadline preservation, finite retries, newer pending work, reconnect, disposal and maximum owned concurrency. Real React/protection tests cover immediate draft protection, own-check grace/failure, authoritative cleanup, temporary restoration and unaffected ordinary work.

Seven additional real-browser tests retain all 47 prior live checks: mandatory draft 429 selected revocation; hanging actual success with real timeout and stale release; draft 503 plus held own summary/private-DOM protection and scroll/caret recovery; incoming history/preview/unread during draft backoff; A→B supersession; independent devices; and exhaustion with live messages and manual recovery. The standalone suite adds deliberate offline-failure cleanup to its prior assertions. Final actual counts are recorded below after execution, not asserted in test code.

## 13. Acceptance criteria evidence

| Criterion | Supporting implementation/test evidence | Result |
| --- | --- | --- |
| AC-001 independent 429 | Separate lane/deadline; mandatory real selected request before draft retry. | PASS |
| AC-002 immediate cleanup | Actual selected summary 404 to DOM/URL/preview/draft cleanup timing. | PASS |
| AC-003 in-flight independence | Held actual draft success cannot delay selected denial. | PASS |
| AC-004 Retry-After | Actual earliest retry at least 15 seconds, despite other reconciliation. | PASS |
| AC-005 draft 503 | Held selected summary and live history remain independently operational. | PASS |
| AC-006 timeout | Real 12-second draft timeout, subsequent retry and late-response rejection. | PASS |
| AC-007 pending draft | Hidden read-only draft/disabled Send retained through temporary failure. | PASS |
| AC-008 authorized recovery | Actual authorized response restores exact body/caret and history anchor. | PASS |
| AC-009 permanent deletion | Restored revoked conversation has verified empty editor; prior metadata tests retained. | PASS |
| AC-010 stale success | Late actual authorized draft response cannot restore denied state. | PASS |
| AC-011 incoming messages | Actual tutor reply renders while draft bucket remains rate-limited. | PASS |
| AC-012 inbox | Authoritative preview/current folder update during draft backoff. | PASS |
| AC-013 unread | Current SQL total and actual shared badge agree during recovery. | PASS |
| AC-014 devices | Two independent same-account contexts clear their own selected private state. | PASS |
| AC-015 bounds | Deterministic owned-callback bounds plus observed response-header concurrency. | PASS |
| AC-016 exhaustion | Four failed attempts, continuing real messages, no unsolicited retry and manual recovery. | PASS |
| AC-017 session isolation | Disposal/account revisions plus preserved held-sign-out/account-switch browser checks. | PASS |
| AC-018 reconnect | Per-lane deadlines plus preserved real restart/listener/offline recovery. | PASS |
| AC-019 prior behavior | All existing messaging/fallback/lifecycle assertions retained. | PASS |
| AC-020 lifecycle investigation | Native probe/aligned baseline, disclosed invalid setup and three consecutive final passes. | PASS (historical cause remains unconfirmed) |
| AC-021 cleanup | Deliberate offline assertion with finally/network/service/authenticated recovery in all three final runs. | PASS |
| AC-022 no churn | Preserved 20-draft minimal batching/search/message/scroll test and coalescing regressions. | PASS |

## 14. Validation results

The independent-review baseline was 673 standard, 128 messaging DB, 30 realtime DB, 47 live and 20 fallback passes; standalone lifecycle had 8 passes/7 failures including its parent. Final comparable core coverage is 900 passes: 688 standard + 128 messaging DB + 30 realtime DB + 54 live, versus 878 previously, adding 15 standard and 7 live checks. Fallback 20 and standalone 16 are separate; the latter passed three consecutive runs, not 48 distinct tests. Focused suites overlap these counts and are not added as separate coverage totals.

| Check | Actual result |
| --- | --- |
| Initial CR-005 probe | RED, 1 failed/0 skipped/cancelled, 30.553 s; no prompt selected summary and retry 15.011 s. History probe did not establish retained visibility. |
| Refined DOM/time probe | RED, 1 failed/0 skipped/cancelled, 30.409 s; zero summary at 5.232 s, retry 15.020 s; history already absent through another unconfirmed path. |
| Quiesced-read privacy reproduction | RED, 1 failed/0 skipped/cancelled, 33.559 s; exact body visible at 5.186 s, no prompt selected request, retry 15.012 s. Initial visible-history read acknowledgement settled before revocation. |
| Aligned standalone baseline | PASS 15/15, 22.39 s; historical offline failure not reproduced. |
| Invalid standalone setup | 10 passed/5 failed with reversed hosts; disclosed setup error, not evidence of a production regression. |
| First final standalone attempt | 14 passed/2 failed of 16 in 22.803 s (new cleanup child plus its parent). Every original case passed. The added browser callback contained a nested function transformed by `tsx` to an unavailable `__name` helper; replacing it with inline checks corrected the test-only serialization error. Three consecutive final executions restarted on the same production bundle. |
| Browser scoped lint | PASS after additions. |
| Standard automated tests | PASS 688/688, 15 new standard regressions, 0 failed/cancelled/skipped. |
| Messaging PostgreSQL integration | PASS 128/128; schema/queries unchanged. |
| Realtime PostgreSQL integration | PASS 30/30; authentication and grants unchanged. |
| Full lint and messaging/realtime/client TypeScript | PASS. |
| Realtime build and final Next.js production build | PASS. |
| Focused CR-005 correction | PASS 1/1 in 32.244 s, zero failed/cancelled/skipped, on the final production build. Measurements below are from this focused execution. |
| Final standalone lifecycle | PASS 16/16 three consecutive times in 27.442/28.128/28.898 seconds on the final production bundle; zero failed/cancelled/skipped. These are 16 distinct cases, not 48 distinct tests. |
| First full live diagnostic | 52 passed/2 failed of 54 in 358.788 s, zero cancelled/skipped. All seven new cases passed; the old selected-summary/search child and its parent failed because its targeted 404 interception prerequisite did not occur. |
| Original-parent causal diagnostic | 34 passed/2 failed of 36 in 136.393 s, zero cancelled/skipped. Passive real-response tracing confirmed messages 200 before restriction, then draft 200 with `canRead:false`; the conversation URL/history were already cleared and the generic unavailable notice was present while the test waited for a selected 404 that had been cancelled. |
| Final live messaging | PASS 54/54 in 342.187 s, zero failed/cancelled/skipped, on the final production bundle. All 47 prior reported cases and 7 additions are retained. |
| Final fallback browser | PASS 20/20 in 64.418 s on the same final production bundle, zero failed/cancelled/skipped, including operation without realtime. |

Development RED/GREEN evidence also includes the new scheduler independence/ownership failures against the original coordinator, and protection tests that initially failed because the gate lacked masking/protection methods and 20 private DOM nodes remained. Two post-change test fixtures required correction: the scroll test mocked list-item geometry while the real anchor helper measures message content (the corrected fixture restored 240 px), and an exhaustion test observed two rather than four attempts after one 60-second fake-clock jump. Microtask-aware 1/2/4-second clock steps corrected the latter fixture without changing retry policy. These overlapping development executions are not added to final coverage totals.

An intermediate typecheck also caught nullable pending-state access while the gate implementation was in progress; safe access corrected it and all final typechecks passed.

Two old controller expectations intentionally asserted the defective draft-first/global-single-owner ordering. They now assert independent one-per-lane/two-total ownership while retaining cancellation and browse behavior. Existing browser privacy/search/stale-success assertions remain: the selected-summary fixture now holds only an actual competing draft response containing that conversation's denied result until the selected 404 cleanup and old-detail 200 release/second absence have both been checked. It then releases the real draft denial and checks absence again, so another denial cannot hide a stale-success regression. The causal trace recorded messages 200 at 77.840 ms, old detail 200 held at 101.313 ms, restriction committed at 111.399 ms and draft denial at 303.344 ms, with no competing detail/messages/read HTTP denial. This was a test ordering assumption exposed by correct independent cleanup, not a production failure. The new HTTP 503 DOM check was also strengthened to query all DOM nodes, including hidden/inert content.

No failed run is omitted or marked skipped. Only fictional fixture data is used. Diagnostics exclude credentials, tickets, cookies, raw identifiers, private message/draft bodies and raw response traces. Screenshot artifacts intentionally contain fictional fixture UI text. Test interception injects dependency failures or delays actual responses; actual access denial and recovery use real authenticated HTTP/PostgreSQL/Socket.IO.

## 15. Original 429 measurements

The access signal timestamp is the relevant authorized server Socket.IO emission; request/response/DOM timestamps are observed by the Node/Playwright harness on the same monotonic clock. DOM cleanup polling gives an observed upper bound, not a production SLA. Measurements stop at cleanup so restored-conversation GETs cannot be mislabeled as revocation checks. Concurrency counts tracked selected-summary/draft requests until response headers or failure; it is not a physical TCP count.

| Observation | Baseline evidence | Final evidence |
| --- | --- | --- |
| Notification→selected summary | None within 5 seconds; later restored GET excluded from revocation evidence. | Focused: 157.918 ms. Full suite: 156.835 ms. |
| History at early probe | Exact selected message body remained visible/in DOM at 5,186 ms. | Focused: absent at 224.475 ms. Full suite: absent at 222.498 ms. Both followed by verified full cleanup. |
| Authoritative selected denial→full cleanup | Not observed through selected summary; old draft recovery eventually removed content. | Focused: 35.303 ms; total notification→cleanup 242.109 ms. Full suite: 31.173 ms; total 232.741 ms. |
| Earliest draft retry | 15,012 ms after injected 429 issuance. | Focused: 15,026.036 ms. Full suite: 15,014.628 ms. No premature retry. |
| Maximum tracked response-header concurrency | One draft, no selected revocation check in the critical window. | Both final executions: two tracked requests, one draft and one selected summary. |

The final full-suite execution measured notification→summary 156.835 ms, authoritative 404→full cleanup 31.173 ms, total notification→cleanup 232.741 ms and earliest draft retry 15,014.628 ms. Its early DOM sample at 222.498 ms contained no selected history row/body. It again observed at most two tracked requests, one draft and one summary. These full-suite samples are separate from the earlier focused measurements above; neither is a production latency guarantee.

The full-suite artifact is ignored `dist/messaging-live-browser/independent-permission-scheduling.json`; the focused sample is retained separately as `independent-permission-scheduling-focused.json` in that directory. Only aggregate timings/counts/booleans are written. Fictional own-access protection screenshots are under ignored `dist/messaging-live-browser/screenshots/`.

## 16. Risks and limitations

The historical independent CR-006 offline failure remains unreproduced; its original cause is unconfirmed and should be investigated in the original environment if it becomes available. Native emulation observations and repeated stability apply to the tested Edge build, without a blanket environmental diagnosis. Legitimate browse rate limits can still defer browse work; the correction isolates unrelated draft limits rather than bypassing shared server policy. Own-access protection temporarily removes private DOM while preserving authorized memory, so unresolved verification remains protected until existing recovery succeeds. Drafts remain memory-only and bounded to 20; browser reload or leaving Messages can discard them. Durable generations and future policy-parity maintenance remain unchanged.

Final resource cleanup was independently verified: both explicit disposable databases had zero fixture schemas, zero other connections and zero public application tables, excluding extension-owned objects. All browser/web/realtime processes and tool sessions were collected. The exact task container `tutorseekers-rt007c-6e40e6` was verified as `postgis/postgis:17-3.7`, automatically removed on stop, bound only to loopback port 64645. Stop succeeded, its exact-name container listing is empty, and ports 3000/3001/64645 have zero listeners. Final full lint, messaging/realtime/client typechecks and Git whitespace checks passed. The 14-file correction remains local and uncommitted; no production deployment, commit or push was performed.

## 17. Railway deployment

Deploy the updated web bundle through the existing process. No database migration, grant expansion, environment variable, dependency, new service or Railway configuration change is required. Existing migrations through 011 remain prerequisites and are not edited. Realtime authentication and socket payloads remain unchanged. No production migration/deployment is performed for validation.

## 18. Manual verification

Use fictional eligible student/tutor accounts in independent browser profiles. Open a conversation, let its displayed read acknowledgement settle, and type distinct retained drafts in two threads. In a local test intercept only the next draft-access response with 429/Retry-After 15; revoke selected read access through the trusted fixture. Verify the draft protects immediately, selected authority is checked promptly, denied content/preview/URL clear and another draft request waits its full deadline. Restore access: the revoked draft must stay empty. Repeat with a held actual draft response and 503, checking independent incoming messages, exact unread totals and authorized restoration. Hold an own selected summary: after 750 ms its private DOM must be replaced by the neutral checking status, then authorized history/scroll/caret must return after release. In the standalone lifecycle harness verify native offline/online, fresh tickets, cookie isolation and finally recovery. Do not share credentials or private payloads as evidence.

## 19. Recommendation for TS-RT-008

CR-005 is verified by the baseline privacy reproduction, independent scheduling tests and final live/browser results. CR-006 investigation, failure cleanup and repeated local stability are supported; the historical initial offline root cause remains unconfirmed and is explicitly retained as a follow-up limitation. All 22 acceptance criteria have the qualified evidence above, and owned resources are removed.

Proceed to TS-RT-008 under normal review with that known CR-006 limitation. This recommendation is for further development, not a claim that the historical failure's cause was fixed or that a production deployment occurred. No TS-RT-008 product feature work is included.
