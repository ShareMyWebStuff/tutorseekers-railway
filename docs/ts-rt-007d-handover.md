# TS-RT-007D browser integration test stabilisation

Baseline: clean `main` at `9c3e4a0`. This test-only maintenance ticket is implemented and verified. All required complete-suite streaks, compatibility checks and owned-resource cleanup are recorded below. No production code, dependency, migration, environment file or Railway resource is changed.

## 1. Executive summary

The browser tests now use explicit boundaries between registered sockets and completed WebSocket upgrades, browser offline events and confirmed server disconnections, sign-out routing and the next sign-in, and React state changes and settled mobile geometry. Observable prerequisites and independent cleanup preserve genuine browser, Better Auth, HTTP, PostgreSQL and Socket.IO coverage. Each complete browser suite passed three consecutive final runs; lifecycle compatibility also passed on Chromium and Chrome. TS-RT-008 is not implemented.

## 2. Original findings and reproduction evidence

The independent review reported intermittent offline connection counts, premature fresh-ticket assertions, service shutdown/cascading failures, duplicate `/account` navigation and a mobile history measurement below 120 px. Those observations are supplied evidence, not invented local reproductions.

| Unchanged local baseline | Result |
| --- | --- |
| Real-time lifecycle, Edge | 16 passed, 0 failed/cancelled/skipped, 26.553 s. All pre-offline transports happened to be WebSocket. |
| Messaging workflows, Edge | 20 passed, 0 failed/cancelled/skipped, 64.670 s. The mobile failure did not reproduce in this execution. |
| Live messaging, Edge | 54 passed, 0 failed/cancelled/skipped, 335.253 s. The retained authentication scenario passed in 5.071 s; the reported duplicate-navigation failure did not reproduce. |

These use the existing unchanged production build `_IjK_qi2BFRmfXbs2rovH`. Passing once does not establish absence of the reported races. Each suite is inspected and measured before its owned test file is edited.

## 3. Causes and scope of each finding

| Finding | Test coordination problem | Evidence/qualification |
| --- | --- | --- |
| TEST-001 | Namespace registration can precede WebSocket upgrade; a count of three alone does not establish transport readiness or session ownership. | Confirmed source gap and independent polling-to-WebSocket observation; unchanged local baseline happened to converge. |
| TEST-002 | Native offline state can precede server disconnection; immediate restoration can race the expected two replacement tickets. | Existing controlled throw followed browser state without awaiting both original socket removals. |
| TEST-003 | Downtime starts without complete transport readiness; stop was outside protected recovery, and cached rejected shutdown could abort later teardown. | Production shutdown deliberately caches its promise; fixture orchestration must account for that without changing production. |
| TEST-004 | Authentication always navigates to `/account`, even immediately after sign-out has already initiated that navigation. | Confirmed duplicate navigation in the helper and independently reported `ERR_ABORTED`. |
| TEST-005 | Empty composer value can precede completion of sending, textarea resizing, font/layout work and viewport rendering. | Immediate geometry measurement in the source; no stable production layout defect established by the passing baseline. |
| TEST-006 | Sequential teardown and shared authentication/service state allow one failure to prevent independent restoration. | Browser fixtures and shared database close returned early on cleanup rejection; retained-draft account restoration depended on the preceding scenario succeeding. |

Repeated validation also exposed a preserved forbidden-send test that treated an absent editor as completed permission reconciliation. That predicate was true during legitimate protected history masking. The captured failure, controlled proof and authoritative read-only completion correction are recorded in section 12.

## 4. Synchronisation corrections

WebSocket-dependent transitions use actual server transports, account/session-scoped ownership and socket identities held only in test memory. Offline checks await removal of both original tab sockets while preserving the independent device. Recovery waits for complete authenticated socket state before exact ticket assertions. Polling-only coverage and production transport configuration remain intact. The complete lifecycle suite has passed three consecutive Edge runs and full Chromium/Chrome compatibility runs.

## 5. Browser lifecycle and fixture cleanup

The shared test cleanup helper attempts every named independent step in order and reports all failed phases after the attempts, including nested pool/schema/admin failures. It retains safe error categories, including a shutdown deadline, without retaining raw cleanup messages or credentials. Its operation wrapper preserves the original assertion when cleanup succeeds and reports both failures when scenario and cleanup fail. Four focused failure-injection regressions exercise rejected cached close, independent teardown, sanitisation and original-error preservation; all four passed, including a targeted repeat after nested phase reporting was refined.

Service cleanup uses actual service instances and startup/listener/HTTP readiness. Recovery never reuses a shutdown instance or re-awaits its rejected cached close before attempting a fresh instance. Final fixture teardown intentionally reports that cached failure while continuing every independent cleanup step. A new real-service regression deliberately throws during downtime, requires the exact original assertion to survive, and verifies a fresh listener plus all three authenticated WebSockets afterward. It passed in all five final lifecycle executions; the original 16 lifecycle cases remain effective. Failed student-page state is not imposed as a prerequisite on unrelated fresh guardian/restricted workflows.

## 6. Authentication navigation

A shared account readiness helper scopes visible form controls so preserved hidden Next.js routes cannot satisfy readiness. Initial blank pages navigate once; a routed account page waits for its real form and authoritative signed-out session instead of navigating again. Sign-out observations are registered before the action and completed in cleanup even if an earlier operation fails. Retained-draft scenarios restore the expected authenticated account through the real interface, leave Messages to clear retained workspace state, and refresh their server actor only after verifying the restored identity.

## 7. Mobile layout investigation

The viewport remains 390 × 844, subject 150 characters and Unicode reply 10,000 characters. Readiness awaits fonts, the correct conversation, completed sending/access checks and three stable geometry samples across consecutive animation frames. Stability is measured independently of the minimum-height assertion, so the helper cannot wait away a genuine layout failure. Existing history ≥120 px, subject wrapping/bounds/keyboard access, Send visibility, usable composer and no horizontal overflow assertions remain; viewport-intersection height is also checked after stability.

All three final complete workflow runs measured header 165 px, full subject heading 96 px, history/visible intersection 172 px, composer 172 px and Send bottom 814.125 px at 390 × 844, with loaded fonts and no horizontal overflow. Each passed the unchanged minimum and accessibility assertions after three stable frames. No stable production layout violation has been established.

| Workflow execution | Frame samples | Final stable frames | Settling time | Visible history |
| --- | ---: | ---: | ---: | ---: |
| Run 1 | 17 | 3 | 153.492 ms | 172 px |
| Run 2 | 16 | 3 | 148.395 ms | 172 px |
| Run 3 | 16 | 3 | 142.466 ms | 172 px |

Each complete log and aggregate geometry sample is retained under ignored `dist/ts-rt-007d/`, including `messaging-run1-mobile-layout.json` through `messaging-run3-mobile-layout.json`. These are local observations, not production timing guarantees.

## 8. Files created and modified

Git and the purpose inventory match: 10 paths, comprising four created files and six modified files, all tests or testing documentation. Created files:

- `tests/browser/browser-test-cleanup.ts` — ordered independent teardown, sanitised phase failures and original-error preservation.
- `tests/browser/account-page-readiness.ts` — visible account-form and authoritative signed-out readiness without duplicate navigation.
- `tests/browser-cleanup.test.ts` — focused failed-close, sanitisation and error-preservation regressions.
- `docs/ts-rt-007d-handover.md` — this evidence, acceptance and operational report.

Modified files:

- `tests/browser/realtime-browser.test.ts` — transport/session prerequisites, offline/recovery and protected real-service lifecycle.
- `tests/browser/messaging-browser.test.ts` — stable mobile geometry, account readiness and resilient workflow cleanup.
- `tests/browser/messaging-live-browser.test.ts` — sign-out/account readiness, shared scenario restoration and independent live fixture cleanup.
- `tests/messaging-test-helpers.ts` — attempt pool/schema/admin cleanup independently and retain cached close failure.
- `docs/realtime.md` — browser lifecycle readiness and repeat-run instructions.
- `docs/messaging.md` — browser account/layout readiness and repeat-run instructions.

## 9. Acceptance criteria

| Criterion | Required evidence | Result |
| --- | --- | --- |
| AC-001 WebSocket readiness | Actual account/session-scoped three-socket WebSocket convergence. | PASS |
| AC-002 offline transition | Both original primary sockets removed; exact independent device preserved. | PASS |
| AC-003 online recovery | Two fresh tab sockets and exact two replacement tickets. | PASS |
| AC-004 forced failure cleanup | Exact controlled assertion, real online HTTP and socket recovery. | PASS |
| AC-005 disconnection confirmation | Server observes both disconnections before controlled throw. | PASS |
| AC-006 service shutdown readiness | Complete expected socket/transport ownership before stop. | PASS |
| AC-007 service recovery | Fresh instance, notification listener/HTTP ready and genuine authenticated sockets. | PASS |
| AC-008 service failure cleanup | Original failure preserved; independent cleanup/recovery attempts continue. | PASS |
| AC-009 authentication navigation | Real sign-out response/routing, visible account form and no duplicate navigation in repeated lifecycle/workflow/live executions. | PASS |
| AC-010 account isolation | Existing private body/draft and unrelated-account regressions retained and passed. | PASS |
| AC-011 authentication recovery | Expected authenticated identity checked/restored between shared scenarios; later stale/offline cases passed. | PASS |
| AC-012 mobile layout | Stable 390 × 844 history height ≥120 px with full subject/message in three complete workflow runs. | PASS |
| AC-013 mobile accessibility | Preserved keyboard subject access and visible usable reply action in all three runs. | PASS |
| AC-014 coverage | Existing meaningful assertions and all prior scenarios retained; all 253 original live assertions remain verbatim. | PASS |
| AC-015 production unchanged | Git inventory contains 10 test/testing documentation paths and no production/configuration/migration change. | PASS |
| AC-016 cleanup | Per-run zero-fixture/connection/listener checks; independent final database checks and verified container/volume removal. | PASS |
| AC-017 repeated lifecycle | Three consecutive complete successful final Edge runs, plus Chromium/Chrome compatibility. | PASS |
| AC-018 repeated workflows | Three consecutive complete successful final runs. | PASS |
| AC-019 repeated live | Three consecutive complete successful post-correction 54-test runs. | PASS |
| AC-020 application regression | Standard/DB tests, lint, types and production builds. | PASS |
| AC-021 diagnostics | Sanitised phase/transport/count/state/layout observations, controlled pending-state proof and cleanup redaction regressions. | PASS |
| AC-022 executable compatibility | Corrected full lifecycle on all available Edge, Chromium and Chrome executables; versions recorded. | PASS |

## 10. Baseline coverage

Independent-review counts were 688 standard, 128 messaging DB, 30 real-time DB, 54 live, 20 messaging workflows and 16 standalone lifecycle: 936 reported tests, with intermittent browser failures. The 846 standard/database checks passed in that review. Local unchanged browser outcomes are in section 2; final counts below will be actual observed results rather than test-count assertions.

## 11. Final validation and repeated executions

All final runs use production build `CSe_KvgOgVgs-W9TPXaVM`, compiled with `NEXT_PUBLIC_REALTIME_URL=http://127.0.0.1:3001`, web `http://localhost:3000` and real-time `http://127.0.0.1:3001`. Build-time database/auth settings were disposable local settings. Distinct hostnames preserve cookie isolation. Suites run sequentially from fresh random-schema fixtures without competing application processes. Live-only test cleanup edits may continue during the already frozen lifecycle/workflow runs; neither the production bundle nor their shared helpers change. Final live-source static verification precedes its own three-run streak.

| Suite | Run 1 | Run 2 | Run 3 | Consecutive passes |
| --- | --- | --- | --- | --- |
| Real-time lifecycle | Edge: 17 P / 0 F / 0 C / 0 S, 38.820 s | Edge: 17 P / 0 F / 0 C / 0 S, 41.226 s | Edge: 17 P / 0 F / 0 C / 0 S, 40.331 s | 3 |
| Messaging browser | Edge: 20 P / 0 F / 0 C / 0 S, 64.432 s | Edge: 20 P / 0 F / 0 C / 0 S, 63.747 s | Edge: 20 P / 0 F / 0 C / 0 S, 63.271 s | 3 |
| Live messaging | Edge: 54 P / 0 F / 0 C / 0 S, 334.523 s | Edge: 54 P / 0 F / 0 C / 0 S, 329.845 s | Edge: 54 P / 0 F / 0 C / 0 S, 326.839 s | 3 |

Result cells show duration and P/F/C/S (passed/failed/cancelled/skipped) for one complete execution, including Node's parent-test counts. Repeated executions do not add distinct coverage. A failure resets the affected complete suite's success streak; isolated reruns do not count.

| Regression check | Observed result |
| --- | --- |
| Standard automated tests | Final repeat: 692 passed, 0 failed/cancelled/skipped, 21.969 s; 688 prior checks plus four cleanup regressions. Initial development run also passed 692 in 15.507 s. |
| Messaging PostgreSQL integration | 128 passed, 0 failed/cancelled/skipped, 41.704 s. |
| Real-time PostgreSQL integration | 30 passed, 0 failed/cancelled/skipped, 13.897 s. |
| Full lint, TypeScript and builds | Final full lint and all messaging/realtime/client type checks passed again after the successful browser streaks. Realtime and Next.js production builds passed. |
| Browser compatibility | Full lifecycle: Chromium 123, 17 P / 0 F / 0 C / 0 S, 40.917 s; Chrome 157, 17 P / 0 F / 0 C / 0 S, 41.585 s, on the same final build as the three Edge runs. |

## 12. Failed diagnostic executions

The initial `realtime:client:typecheck` failed at the new standalone fixture's service ownership records: generic `ReturnType` lost the concrete Socket.IO event contract and rejected the correctly inferred instance type. An explicit `ServerToClientEvents` test type corrected that declaration without casts or runtime changes; the affected typecheck and scoped lint then passed. The production build and other static checks had passed. No browser streak began before this correction.

During live-test cleanup editing, a lightweight syntax audit caught a wrapper spanning the bounded-draft SQL helper; its scope was corrected before any final live execution. The subsequent source parse had zero diagnostics and retained all 253 original assertion calls verbatim, with additional readiness checks. Messaging/client typechecks then identified an evolving empty array captured by a new async cleanup callback. Its type is now derived explicitly from the fixture factory; both affected checks passed after that test-only correction. No runtime behaviour or shared helper changed, so the already completed lifecycle streak remained valid.

No failures occurred in the three unchanged local browser baselines or the standard/database checks.

The first final live execution passed 54/54 in 329.243 s. Its next execution completed with 52 passed and 2 failed of 54 (the preserved forbidden-send child and its parent), 0 cancelled/skipped, in 330.323 s. The actual POST returned the expected 404/`NOT_AVAILABLE`; the immediate readable-history role-count assertion then observed 0 rather than 1. All later account, retained-draft, offline and bounded-20 scenarios passed, and cleanup independently verified zero schemas/connections/listeners. These two executions are retained separately from the new final consecutive-success streak.

The old completion predicate only required the editor to disappear. Source review confirmed it also disappears during **Checking reply availability…**, while the selected-access gate may legitimately protect history behind a held own-summary after 750 ms. Thus editor absence does not establish settled authorized read-only history. The controlled real-response replay confirmed `checkingAccess=true`, history role count 0, all history body nodes 0 and editor count 0 after the real POST 404 while actual summary 200 responses remained held. This reproduces the insufficient old predicate without treating the protected transient state as permanent read loss.

The corrected test releases the actual summaries, awaits their handlers plus the exact authoritative read-only status and cleared history protection, then retains every original history/URL/draft/single-send assertion. The strengthened child passed in 3.423 s and its focused original parent passed 36/36 in 113.700 s, with 0 failed/cancelled/skipped and verified zero schemas/connections/listeners. Affected live-file lint and messaging/client typechecks then passed. No production change or build replacement is involved. The full-54 streak restarted from zero after this correction and subsequently passed all three complete executions recorded in section 11. Earlier pass/failure/focused artifacts remain separate from `live-final-run1/2/3` results. Final source audit retained every original live assertion: 253 baseline calls remain verbatim, 260 total calls, zero syntax diagnostics.

## 13. Browsers and isolated environment

Windows/PowerShell, Node.js 24.10.0, npm 10.8.2, installed Next.js 16.5.1 and existing `playwright-core`. Available executables are Edge 159.0.4402.55, Google Chrome 157.0.8103.79 and cached Chromium 123.0.6312.4. The corrected full lifecycle suite passed on all three. No browser download or dependency installation was required.

PostgreSQL 17/PostGIS 3.7 used task-owned disposable container `tutorseekers-rt007d-e319e4`, loopback port 64646 and the explicitly guarded `tutorseekers_messaging_test`/`tutorseekers_realtime_test` databases. Credentials are not recorded here. Test setup applied existing migrations only inside random test schemas; extension objects were excluded from cleanup assertions. Normal databases and Railway were not used. `.env` was not modified: Next.js read local environment files, but database, authentication and compiled public-origin settings were explicit disposable/local overrides.

## 14. Production behaviour and operational requirements

Git verification confirms no production application, authentication, socket, permission, styling, request scheduling, database migration/schema, dependency or configuration change. All 10 paths are tests or testing documentation. No database migration, grant change, new dependency, production environment variable or Railway configuration change is required. No commit, push or deployment is performed. No genuine production defect has been independently established; the previously reported shutdown/mobile symptoms were not reproduced as stable application defects in this environment.

## 15. Outstanding risks and limits

The originally supplied intermittent signatures did not reproduce in the unchanged local baselines; source gaps and independent-review evidence informed their corrections. The additional forbidden-send readiness failure was locally observed, diagnosed and corrected as recorded above. Verification is local Windows/headless testing on the listed executable versions; hosted CI and other operating systems were not run. Three consecutive successes are evidence for these executions, not a universal no-flakiness guarantee. No material acceptance criterion remains blocked or unverified within the requested scope.

Final cleanup was independently checked after all browser processes and sessions closed. Each explicit disposable database had zero remaining fixture schemas, zero other connections and zero public application tables. The exact task container's image, automatic-removal flag and sole loopback binding were verified before stopping it. The container and its recorded anonymous data volume are absent afterward. Active loopback bind probes succeeded on ports 3000, 3001 and 64646 and immediately closed, confirming the reserved ports are free without relying on restricted process-list permissions. Shared images and normal development resources were not removed. The correction remains local and uncommitted.

## 16. Readiness for TS-RT-008

Ready to proceed to TS-RT-008 under normal code review: all six requested findings are addressed, all 22 acceptance criteria have supporting evidence, every browser suite completed its required three-pass streak, compatibility checks passed and owned resources were removed. No separate production defect was established, and no database migration or Railway configuration change is required. No TS-RT-008 implementation, commit, push or deployment is included.
