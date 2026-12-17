# TS-CHAT-002 — Administrator Chat Room Management

This handover records TS-CHAT-002 on 17 December 2026. The thirteen final source checks passed, including 1,456 unique unit tests; 519 PostgreSQL tests passed; the administrator browser suite passed three consecutive times; and all nine current private-browser commands passed 193 records. The CSS zoom and separate 720 × 500/density-2 reflow approximation each passed one current test. Exact owned resource teardown passed. This document is regenerated from those completed records before the closing file/link reviews and consolidated evidence checker; their separate result files establish those later audit outcomes. Historical ticket results are not counted as current executions. No deployment or automatic production room creation is implied.

## 1. Executive summary

The ticket introduces an authenticated administrator interface for platform-room creation, configuration, lifecycle management, tutor-room oversight and safe audit metadata. It extends the existing PostgreSQL chat domain, Better Auth and Next.js application without new dependencies. It adds no public member navigation, chat participation, full membership/message moderation or group transport. See the [administrator guide](chat-room-administration.md) for operational use.

All core administrator acceptance evidence passed, including fifteen browser scenarios in each of three fresh runs, accessibility/focus checks, six responsive widths, nine selected zoom/reflow captures (eight required and one additional overview-card view), additive migration checks and query measurements through 10,000 rooms/100,000 memberships. The nine current private-browser regressions passed 193 records and exact teardown preserved normal resources. The implementation is ready for independent senior engineering review before TS-CHAT-003. Closing file/link review and consolidated evidence verification follow this handover regeneration; local synthetic results do not certify production capacity.

## 2. Starting Git commit

The starting commit is `1d7c831f7e37d9eeb76e4e2037ff404eeed08c4c` on `main` (`feat(chat): room permission and database integrity corrections`). Read-only inspection showed a clean starting tree. The preceding foundation commit is `057c63c`. The implementation remains uncommitted with HEAD unchanged. Current inventory is 47 files: 10 modified and 37 new. The verified frozen functional source remains unchanged. The closing file/link reviews and consolidated evidence record are generated after this handover regeneration and carry their own outcomes.

## 3. TS-CHAT-001A prerequisite verification

Source review found additive migration `018_chat_room_permission_corrections.sql`, the canonical `platform_admin > room_owner > room_moderator > room_member` hierarchy and durable restriction layers. The corrected draft admission trigger uses the NULL-safe admission check. Member departures use the dedicated caller-only operation. Body and participant projections apply individual blocking rather than treating one peer block as a room-wide prohibition.

All five required areas were present at the start: individual block isolation; lower-authority restriction floors; voluntary-departure separation; ordinary platform-draft admission denial; and safeguarding requirements. The current 183-record chat PostgreSQL suite passed, including the corrective blocking, hierarchy, departure, draft-admission, migration and safeguarding cases. These are newly executed results, separate from the historical corrective handover. Activation eligibility was also tightened for both active and locked restoration so an expired, owner-ineligible or unsupported supervised room cannot be reopened through a read-only destination.

## 4. Architecture decisions

Administrator pages use server-side session checks and administrator-specific repository projections. The same PostgreSQL transaction architecture, room permissions, validators, optimistic room version, ownership and audit records remain authoritative. Bounded administrator aggregates/listing cover rooms hidden from ordinary discovery. Narrow DTOs exclude content, private cursor state and protected identity details unnecessary to the UI.

HTTP operations use the existing authenticated application strategy, with explicit same-origin protection, bounded input, current administrator checks, durable creation idempotency, room-version fences and safe errors. The session-bound administration scope prevents retained forms from being submitted under a different signed-in session; it is not a substitute for current authority.

The page bootstrap uses React `cache` only to deduplicate the administrator helper within one server request. This is not a shared/public Next.js data cache. Each repository operation still independently resolves current locked database authority, and HTTP operations remain uncached. Create/update/status share canonical domain mutation helpers rather than a second lifecycle implementation.

## 5. Files created

The current inventory contains 37 new files:

| Area | Paths |
| --- | --- |
| Administration domain (8) | `src/lib/chat-rooms/admin-api.ts`, `admin-http-validation.ts`, `admin-presentation.ts`, `admin-repository.ts`, `admin-scope.ts`, `admin-service.ts`, `admin-types.ts`, `admin-validation.ts` |
| Persistence | `db/migrations/019_chat_room_administrator_requests.sql` |
| Pages/states (7) | `src/app/admin/chat-rooms/page.tsx`, `new/page.tsx`, `[roomId]/page.tsx`, `[roomId]/edit/page.tsx`, `loading.tsx`, `error.tsx`, `not-found.tsx` |
| HTTP routes (5) | `src/app/api/admin/chat-rooms/route.ts`, `authority/route.ts`, `[roomId]/route.ts`, `[roomId]/status/route.ts`, `[roomId]/audit/route.ts` |
| UI (7) | `src/components/chat-admin/confirm-dialog.tsx`, `form-utils.ts`, `lifecycle-controls.tsx`, `presentation.tsx`, `room-form.tsx`, `room-overview.tsx`, `session-boundary.tsx` |
| Domain verification (4) | `tests/chat-admin-api.test.ts`, `tests/chat-admin-benchmark.test.ts`, `tests/chat-admin-domain.test.ts`, `tests/integration/chat-admin-management.test.ts` |
| Browser verification | `tests/browser/chat-admin-browser-fixture.ts`, `tests/browser/chat-admin-browser.test.ts` |
| Measurements | `benchmarks/chat-room-administration.ts` |
| Documentation | This handover and `docs/chat-room-administration.md` |

## 6. Files modified

The current ten modified files are:

| Path | Purpose |
| --- | --- |
| `README.md` | Administrator entry points, migration and commands |
| `docs/chat-rooms.md` | Current administrator architecture and operational references |
| `package.json` | Dedicated administrator browser command |
| `shared/auth-return.ts` | Fixed allowlisted administration sign-in return destination |
| `src/app/dashboard/page.tsx` | Current-authority administrator section |
| `src/lib/chat-rooms/permissions.ts` | Eligibility checks for active and locked restoration |
| `src/lib/chat-rooms/repository.ts` | Shared canonical mutation helpers and typed transactional capacity guard |
| `tests/integration/chat-migration.test.ts` | Additive 019 clean/populated installation and integrity inventory |
| `tests/messaging-email-auth-return.test.ts` | Fixed administration-return regression |
| `tsconfig.chat.json` | Administrator pages, HTTP, UI, browser, domain tests and measurement type coverage |

Earlier migrations and historical TS-CHAT-001/001A/realtime handovers are unchanged. Generated screenshots, command logs, plans and private fixture credentials remain ignored under `dist/`. The earlier 46-file review predates the final `docs/chat-rooms.md` addition. The closing 47-file UTF-8/whitespace/link reviews run after this regeneration, followed by consolidated evidence verification; this paragraph does not assert that those later checks have already run. Source proof v2 passed: all 536 frozen non-document files retain their raw-byte fingerprint `15a088100ff30270f8544590d3354137685b5d3aa9f3fc4c21d25b1d0d009423`; dependencies, migrations 001–018 and historical handovers retain their Git content. Source-proof v1's failure on `001_auth.sql` was a checker mismatch between CRLF checkout bytes and LF Git content. Only that comparison was corrected; no migration was edited to satisfy it. Both checker outcomes are retained.

## 7. New application routes

| Route | Purpose |
| --- | --- |
| `/admin/chat-rooms` | Overview, overall statistics, filters and paginated results |
| `/admin/chat-rooms/new` | Platform draft/create-and-publish form |
| `/admin/chat-rooms/[roomId]` | Safe room detail and audit activity |
| `/admin/chat-rooms/[roomId]/edit` | Versioned configuration editing |
| `GET /api/admin/chat-rooms` | Authorised statistics and room page |
| `GET /api/admin/chat-rooms/authority` | Current session-bound administration scope |
| `POST /api/admin/chat-rooms` | Durable idempotent platform creation |
| `GET /api/admin/chat-rooms/[roomId]` | Safe management detail |
| `PATCH /api/admin/chat-rooms/[roomId]` | Versioned configuration patch |
| `POST /api/admin/chat-rooms/[roomId]/status` | Confirmed versioned lifecycle change |
| `GET /api/admin/chat-rooms/[roomId]/audit` | Bounded administrative activity |

## 8. Administrator navigation

The authenticated dashboard adds **Administration → Manage chat rooms** only for a currently authorised administrator. Existing Dashboard, Messages, Lessons, Account and Sign Out behavior remains in place. There is no unfinished public Chat Rooms entry.

## 9. Authentication and authorisation

Each protected page/read/write verifies the current Better Auth session and database role/suspension independently. Ordinary roles cannot enumerate private names, IDs, owners, membership summaries or statistics. Signed-out pages follow the current sign-in flow. Authenticated nonadministrators receive a safe denied response. Mutation scope, origin checks and authority checks also apply to direct requests and retained tabs.

Browser scenarios B, K and L passed in all three final runs for student/tutor/guardian direct routes and requests, anonymous requests, role removal, suspension, revoked sessions and another session's scope. Forty-five HTTP security unit tests and the administrator PostgreSQL cases also passed. HTTP checks cover strict origin/content type, 64 KiB declared/streamed body bounds, UTF-8/JSON validation, upload abort/deadline cancellation, safe error mapping, confirmation, current authority, rate limiting and scope binding.

## 10. Room creation

The server assigns platform ownership, leaves tutor owner empty and records the authenticated creator. Draft is the recommended/default action. Publication is explicit. Existing domain text, posting-policy, audience, expiry and platform capacity limits are reused. Unsupported ownership/account fields are rejected. Creation and its audit are transactional.

## 11. Room configuration editing

The permitted patch covers name, description, subject, education level, visibility, audience, posting mode, capacity, rules and expiry. Immutable ownership, creator, time, sequence and existing records are preserved. Capacity is checked transactionally against current active membership. Significant privacy/membership changes require explicit confirmation. Validation errors preserve entered values.

## 12. Lifecycle management

UI destinations derive from canonical domain permissions. Locking retains permitted history reading but stops posting/admission. Suspension removes ordinary access and cannot be reversed by a tutor. Archiving closes ordinary discovery and preserves records. Explicit restoration rechecks configuration, expiry, supported audience, owner eligibility and independent member restrictions. No permanent deletion action is introduced.

See the [canonical lifecycle matrix and administrator instructions](chat-room-administration.md#lifecycle-controls). Current PostgreSQL lifecycle cases and final browser D/G/H/I passed. Independent member restrictions, ownership, memberships and message records survived the tested restoration operations.

## 13. Tutor-owned room oversight

Administrators can oversee appropriate tutor-room configuration, safe owner display/eligibility, aggregate membership and activity, including owner-unavailable rooms. No ownership transfer/conversion, automatic administrator membership, tutor verification bypass or message-content privilege is granted.

## 14. Audit history

Administrator activity uses bounded keyset pagination, meaningful event descriptions, safe actor names and UK date presentation. Deleted accounts use a safe former-actor label. Configuration/lifecycle writes and audits share one transaction. No raw JSON, credentials, private email, private read state or room message bodies are returned. Idempotent creation and lifecycle no-ops do not duplicate logical audit events.

## 15. Database migrations

New additive migration: `019_chat_room_administrator_requests.sql`. `chat_room_admin_create_request` stores the protected actor/request UUID key, canonical JSON payload and unique room reference. `chat_room_admin_rate_limit` stores independent per-user administrator read/write windows and counts. Both revoke PUBLIC access; no new privileged function or realtime/worker grant is introduced. Earlier migrations and the nine canonical chat trigger functions remain unchanged.

Required local command: `npm run db:migrate`. Use the intended private connection and existing migration principal; do not reset a developer database. Clean migration installation, populated 016/017 corrective upgrades and the populated administrator migration upgrade all passed within the 183-record chat PostgreSQL suite. Existing room/audit/private messaging data and least-privilege boundaries were checked.

## 16. Search and filtering

Search covers room name, subject, education level and safe owner name. Filters cover ownership, lifecycle, visibility, supported audience and effective availability. Sorting uses a fixed allowlist with deterministic secondary order. URL parameters preserve the selected dataset. Keyset cursors are dataset-bound and pages are bounded to 25; obsolete dataset cursors are discarded. Overall statistics are independent of filters, and active membership counts are not online occupancy.

## 17. Concurrency protection

Every edit and status mutation carries the expected room version. A stale second administrator receives a conflict without overwriting the first saved result. The UI preserves unsaved values and permits deliberate review/reload. Capacity reduction takes the canonical room UPDATE lock, checks the current active count and returns `CAPACITY_EXCEEDED` without an audit/write on failure. PostgreSQL capacity/admission races, duplicate creation and concurrent administrator changes passed; browser K passed three times without overwriting the first saved value.

## 18. Duplicate request protection

Creation uses a durable request UUID scoped to the authenticated protected creator identity. Identical retries return the original room and do not duplicate creation audit; changed payload reuse conflicts. An identical request remains replayable after its saved room expires, without reactivation. New requests validate expiry against authoritative current time. Identical names remain legal. Browser M passed in all final runs and inspected exactly one room/creation audit. PostgreSQL tests also passed for a new expired request creating zero room/request rows and an original retry returning the same expired room with an unchanged audit.

## 19. Accessibility verification

All three final browser N runs passed named/described confirmation dialogs, focus entry/trapping/return, forward and reverse Tab navigation and Escape dismissal. F/K passed accessible validation/conflict alerts, `aria-invalid` and preserved values. K also verifies that same-session revalidation retains the same document, same controlled field and unsaved input. Independent visual review covered the fourteen administration states and found no blocking clipping, overlap or brand inconsistency; final empty/unavailable/validation captures were also inspected.

Two separate current one-test exercises passed. The first applied `document.documentElement.style.zoom = "2"` to overview, create, long detail and confirmation; native runner 11,254.4026 ms, command 11,331.2555 ms. CSS zoom retains desktop breakpoints and produced P3 table-header crowding in that artifact. The selected v4 run used a separate browser context configured with a 720 × 500 CSS viewport and device scale factor 2, copied only the fictional authenticated storage state, and retained CSS zoom `1`, as an approximate 200% reflow of a 1440 × 1000 display; native runner 11,682.8241 ms, command 11,772.8811 ms. Its measured pages had no page-level horizontal overflow, and the confirmation fit the viewport with focus entry/Escape return. Dialog bounds were x=104, y=148.25, width=512, height=203.5 CSS pixels.

The two failed diagnostic reflow runs are retained: `final-admin-zoom-reflow-v1` had 0 passed/1 failed record, native 10,728.1560 ms and command 10,825.0751 ms; `final-admin-zoom-reflow-v2` had 0 passed/1 failed record, native 10,462.7746 ms and command 10,552.0944 ms. They used a raw CDP device-metrics override that Playwright full-page screenshot restoration reset to the fixture viewport. V2 diagnostics measured an actual 1440 × 1000 viewport at density 1 before the test compared its desktop dialog against 720 × 500 bounds. Only the ignored test harness changed: context-owned 720 × 500/density-2 settings survive captures, verify the actual dialog viewport and retain the same overflow/focus/dialog assertions. V3 passed 1/1 with native 12,118.6384 ms and command 12,198.4111 ms; its very tall full-page overview raster had a compositor capture seam. Selected v4 keeps that passing behavior and captures the overview/dialog as viewport images plus an additional overview-card viewport, avoiding the raster artifact. The unchanged product passed selected v4; v1/v2 failures and the v3 pass/images remain retained rather than being overwritten.

| Reflow approximation capture | CSS viewport | Device scale factor | CSS zoom | Actual scroll width |
| --- | --- | ---: | --- | ---: |
| `zoom-reflow-200-overview` | 720 × 500 | 2 | `1` | 720 |
| `zoom-reflow-200-create` | 720 × 500 | 2 | `1` | 720 |
| `zoom-reflow-200-detail` | 720 × 500 | 2 | `1` | 720 |

Some original final-round captures show Sign In beside server-authorized administration content. A still frame cannot distinguish readiness from a failed or limited client session request; the existing navbar does not separately present session errors. Server/API authority passed independently. The fresh reflow exercise waited for stable Sign Out before measuring each page and recorded only sanitized client session HTTP status counts: 200: 6. The original capture limitation is not attributed solely to initial hydration.

These are CSS layout zoom and viewport/density emulation, not native browser-chrome zoom. No screen-reader trial, formal contrast measurement or full WCAG conformance certification is claimed. The measurement artifact explicitly records `emulationOnly: true`, `nativeBrowserZoomTested: false` and `fullWcagConformanceCertified: false`.

## 20. Responsive design evidence

All three final browser N runs passed at 320, 375, 768, 1024, 1440 and 1920px. Each checks overview, long room detail, confirmation dialog and create form for page-level overflow; dialog focus and dismissal are checked at every width. The visual loop reuses each loaded page across the six viewports, preserving all width/state assertions while avoiding eighteen artificial full navigations and repeated bootstrap rate charges. No rate limit was increased, reset or bypassed and no arbitrary readiness sleep was added.

## 21. Screenshot locations

The fourteen files below all exist in the first final run's ignored directory: `dist/ts-chat-002/screenshots/final-admin-browser-round-1-v1/`. Equivalent independent sets exist under `final-admin-browser-round-2-v1/` and `final-admin-browser-round-3-v1/`.

| Required state | Filename |
| --- | --- |
| Administrator dashboard | `01-administrator-dashboard-1440.png` |
| Overview | `02-room-overview-1440.png` |
| Mobile overview | `03-room-overview-mobile-320.png` |
| Create form | `04-create-room-1440.png` |
| Validation | `05-validation-error-1440.png` |
| Room detail | `06-room-detail-1440.png` |
| Edit form | `07-edit-room-1440.png` |
| Lock dialog | `08-lock-confirmation-1440.png` |
| Suspend dialog | `09-suspend-confirmation-1440.png` |
| Archive dialog | `10-archive-confirmation-1440.png` |
| Audit activity | `11-audit-history-1440.png` |
| Empty search | `12-empty-search-1440.png` |
| Unavailable tutor owner | `13-unavailable-tutor-room-1440.png` |
| Stale conflict | `14-stale-version-conflict-1440.png` |

Each final directory contains 31 captures: these fourteen required states, six create widths, six dialog widths and five additional overview widths (the required mobile capture supplies the sixth). Additional names are `responsive-overview-{width}.png`, `responsive-create-{width}.png` and `responsive-lock-dialog-{width}.png`. The three runs therefore preserve 93 captures without overwriting earlier evidence.

The four current CSS zoom captures are `dist/ts-chat-002/screenshots/final-admin-zoom-v1/zoom-200-overview.png`, `zoom-200-create.png`, `zoom-200-detail.png` and `zoom-200-lock-dialog.png`. Independent UI review inspected fourteen development captures; root review additionally inspected final empty results, unavailable owner and validation states. Earlier failed-run screenshots and sanitized diagnostics remain under `admin-browser-development-v1/` and `admin-browser-development-v2/` to preserve the red/green investigation.

Root opened and directly reviewed all fourteen final-round-1 required captures; `dist/ts-chat-002/root-final-visual-review-v1.json` records their hashes, inspection scope and limitations. This is actual screenshot inspection, separate from automated capture. Five selected current reflow captures are under `dist/ts-chat-002/screenshots/final-admin-zoom-reflow-v4/`: `zoom-reflow-200-overview.png`, `zoom-reflow-200-create.png`, `zoom-reflow-200-detail.png`, `zoom-reflow-200-lock-dialog.png` and `zoom-reflow-200-overview-cards.png`. Root opened and inspected all five; `dist/ts-chat-002/root-reflow-visual-review-v1.json` records their hashes, dimensions, measurements and limitations. Their measured viewport, density, scroll widths, stable authenticated-navbar barrier, sanitized session statuses and dialog bounds are retained in `zoom-reflow-measurements.json`. Native runner and command timings are recorded in section 19.

## 22. Unit test results

| Command | Passed / failed / skipped / cancelled | Native runner ms | Command ms | Log label |
| --- | --- | ---: | ---: | --- |
| `npm test` | 1,456 / 0 / 0 / 0 | 36,515.6526 | 36,898.9180 | `final-unit-v1` |
| `npm run chat:test` | 233 / 0 / 0 / 0 | 6,024.7573 | 6,449.2050 | `final-chat-unit-v1` |
| `npm run messaging:test` | 543 / 0 / 0 / 0 | 23,359.5824 | 23,771.2213 | `final-messaging-unit-v1` |
| `npm run realtime:test` | 474 / 0 / 0 / 0 | 10,974.5256 | 11,501.9342 | `final-realtime-unit-v1` |

All exited 0 with zero TODOs. The scoped commands rerun subsets of the 1,456 unique `npm test` records; they must not be added to that total. Chat includes 36 administrator domain tests, 45 HTTP security tests and 26 benchmark safety/distribution tests alongside the existing 126 chat records. Logs and exact command metadata are `dist/ts-chat-002/{label}.log` and `{label}.command.json`.

## 23. PostgreSQL integration results

| Executed command | Passed / failed / skipped / cancelled | Native runner ms | Command ms | Log label |
| --- | --- | ---: | ---: | --- |
| `npm run chat:test:db` | 183 / 0 / 0 / 0 | 101,583.7291 | 101,964.7181 | `final-chat-db-v1` |
| `node --import tsx --test --test-concurrency=1 tests/integration/messaging-*.test.ts` | 269 / 0 / 0 / 0 | 184,671.8468 | 184,747.9017 | `regression-messaging-db-v1` |
| `npm run realtime:test:db` | 67 / 0 / 0 / 0 | 29,739.6368 | 30,089.6532 | `regression-realtime-db-v1` |

All exited 0, yielding 519 distinct PostgreSQL test records and zero TODOs. The chat total includes nineteen administrator records and the clean/populated migration checks. The messaging command ran every unchanged test/assertion selected by `npm run messaging:test:db`, but deliberately serialized files with `--test-concurrency=1` under the owned 512 MiB database cap. The parallel package alias itself was not run; this is an explicit execution difference, not a claim that the alias passed.

All used newly owned disposable loopback databases/schemas with normal constraints and triggers enabled. No developer database reset, real account mutation, Railway connection or real provider delivery occurred. Exact teardown passed after every browser process closed: five audited task databases had zero other clients and zero fixture schemas, all audit pools closed before the single stop, OOM kills were zero, and the owned container/anonymous volume were absent afterward. All five original containers/states/resources and the cached image were preserved; ports 3100/3101/3102 and task port 64873 were clear. No database operation occurred after stop and no process-kill, volume-deletion or image-deletion command was issued. Evidence is `dist/ts-chat-002/final-teardown-v1.result.json`; report elapsed 6,541.2315 ms, command 6,920.9410 ms.

## 24. Browser automation results

`npm run chat:test:admin` passed A–O against the final production Next.js build, real Better Auth browser sessions and isolated PostgreSQL in three consecutive runs. Each invocation reports sixteen records: one parent and fifteen sequential scenario subtests. The three runs are repetitions of the same coverage, not 48 distinct scenarios. Administrator APIs were not mocked. Runtime was installed Chromium/Edge `159.0.4402.55`.

| Scenario | Evidence focus | Actual result |
| --- | --- | --- |
| A | Dashboard entry, real overview/statistics | PASS ×3 |
| B | Student/tutor/guardian/anonymous routes and direct operations denied | PASS ×3 |
| C | Platform draft persistence and ordinary discovery/admission exclusion | PASS ×3 |
| D | Explicit publication and eligible discovery | PASS ×3 |
| E | Persisted edit and immutable fields | PASS ×3 |
| F | Name/capacity/expiry validation, alert and preserved input | PASS ×3 |
| G | Lock/read/post/admission behavior and unlock | PASS ×3 |
| H | Tutor suspension, owner denial and independent restrictions | PASS ×3 |
| I | Archive/restore and preserved membership/messages | PASS ×3 |
| J | Search/filter/clear/empty and identical-name keyset pagination | PASS ×3 |
| K | Two sessions, scope binding, conflict, same-document revalidation and unsaved input | PASS ×3 |
| L | Role removal, suspension and session revocation | PASS ×3 |
| M | Durable retry, one room/audit, ownership and origin rejection | PASS ×3 |
| N | Six widths, long content, keyboard dialogs and screenshots | PASS ×3 |
| O | Private content/read-state/identity privacy and no automatic membership | PASS ×3 |

## 25. Three consecutive administrator browser runs

Use a fresh owned fixture/schema/auth secret and reserved loopback listener for each invocation. Contexts are retained within a run to bound session/rate pressure. Only an observed `429` retry deadline permits an authentication backoff; arbitrary readiness sleeps and rate-budget resets are not used.

| Consecutive run | Passed / failed / skipped / cancelled | Native runner ms | Command ms | Evidence label |
| --- | --- | ---: | ---: | --- |
| 1 | 16 / 0 / 0 / 0 | 42,074.3380 | 42,473.8325 | `final-admin-browser-round-1-v1` |
| 2 | 16 / 0 / 0 / 0 | 41,871.5688 | 42,261.2034 | `final-admin-browser-round-2-v1` |
| 3 | 16 / 0 / 0 / 0 | 41,436.2178 | 41,787.1182 | `final-admin-browser-round-3-v1` |

All exited 0 with zero TODOs. The serial controller ran from `2026-12-17T15:58:24.540Z` to `16:00:31.314Z`; its phase record is `dist/ts-chat-002/final-admin-browser-rounds-v1.phase.json`. No source changes intervened between these three runs.

Earlier full development runs are retained: v1 reported 8 passed/8 failed records in 104,353.3433 native ms; v2 reported 11 passed/5 failed in 87,279.1461 native ms. The v1 investigation found the initial-session revalidation reload loop (P1), plus premature streamed-route/form checks and an incorrect search-fixture expectation. After the boundary fix, H/I/K/L passed in v2. Remaining harness issues were the application's actual concealed-resource heading, a text selector matching hidden preserved React Activity content, and eighteen rapid responsive navigations exhausting the unchanged administrator read budget. Semantic visible-role selectors, actual form/authority barriers and three reused responsive page loads corrected these cases. The final sequence began only after those changes and the final build; failures were not discarded or concealed with sleeps, automatic stale retries or increased/reset rate budgets.

## 26. Regression results

All thirteen final source commands exited 0. Exact commands, durations and outcomes are retained in `dist/ts-chat-002/final-source-checks-v1.phase.json` and the corresponding logs/command records:

| Executed command | Result | Command ms | Evidence label |
| --- | --- | ---: | --- |
| `npm test` | PASS, 1,456 | 36,898.9180 | `final-unit-v1` |
| `npm run chat:test` | PASS, 233 | 6,449.2050 | `final-chat-unit-v1` |
| `npm run messaging:test` | PASS, 543 | 23,771.2213 | `final-messaging-unit-v1` |
| `npm run realtime:test` | PASS, 474 | 11,501.9342 | `final-realtime-unit-v1` |
| `npm run lint` | PASS | 22,274.3756 | `final-lint-v1` |
| `node node_modules/typescript/lib/tsc.js --noEmit --incremental false` | PASS | 9,782.7154 | `final-global-types-v1` |
| `npm run messaging:typecheck` | PASS | 10,352.5800 | `final-messaging-types-v1` |
| `npm run realtime:typecheck` | PASS | 7,997.8610 | `final-realtime-types-v1` |
| `npm run realtime:client:typecheck` | PASS | 7,764.8977 | `final-client-types-v1` |
| `npm run chat:typecheck` | PASS | 6,566.3763 | `final-chat-types-v1` |
| `npm run perf:typecheck` | PASS | 5,767.0280 | `final-perf-types-v1` |
| `npm run build` | PASS | 12,350.4669 | `final-web-build-v1` |
| `npm run realtime:build` | PASS | 2,769.2910 | `final-realtime-build-v1` |

The final web build ID is `bOEeKYZcprp7jDzYfUDFM`. Builds used fictional test configuration and an explicitly separate realtime origin; ordinary environment files and services were preserved.

All nine required private-browser commands passed 193 test records with zero failures/skips/cancellations/TODOs. Each used the current production build, fresh disposable schemas, actual authentication and established local fake push/email providers. These are current-ticket executions.

| Executed command | Actual result | Exact evidence label |
| --- | --- | --- |
| `npm run messaging:test:browser` | PASS, 20 records; native 87334.8516 ms, command 87692.2816 ms, exit 0 | `regression-messaging-test-browser-v1` |
| `npm run messaging:test:live` | PASS, 54 records; native 484570.5367 ms, command 484916.0875 ms, exit 0 | `regression-messaging-test-live-v1` |
| `npm run messaging:test:recovery` | PASS, 24 records; native 542684.5245 ms, command 543070.9415 ms, exit 0 | `regression-messaging-test-recovery-v1` |
| `npm run messaging:test:typing` | PASS, 19 records; native 461221.6759 ms, command 461561.7276 ms, exit 0 | `regression-messaging-test-typing-v1` |
| `npm run messaging:test:presence` | PASS, 19 records; native 560480.7575 ms, command 560826.8817 ms, exit 0 | `regression-messaging-test-presence-v1` |
| `npm run messaging:test:receipts` | PASS, 16 records; native 461297.4317 ms, command 461698.8694 ms, exit 0 | `regression-messaging-test-receipts-v1` |
| `npm run messaging:test:push` | PASS, 17 records; native 230251.4293 ms, command 230678.9463 ms, exit 0 | `regression-messaging-test-push-v1` |
| `npm run messaging:test:email` | PASS, 7 records; native 77404.6379 ms, command 77796.2691 ms, exit 0 | `regression-messaging-test-email-v1` |
| `npm run realtime:test:browser` | PASS, 17 records; native 53215.0835 ms, command 53586.1559 ms, exit 0 | `regression-realtime-test-browser-v1` |

No real emails or push notifications were sent. All nine current browser aliases passed 193 total records with zero failures, skips, cancellations or TODOs; the individual rows above use their actual native summaries and command metadata. These are current-ticket executions, independent of historical handovers.

## 27. Performance measurements

Three selected current administrator datasets passed. Their reports and source-after records all verify the same source fingerprint, `7162a3e4039c4d8c4a17aa455da2030471481e8ea363e5b5c627d8bdd1608cae`, with before/after source unchanged. Earlier exploratory measurements are retained but are not substituted for these selected runs.

| Selected report under `dist/ts-chat-002/` | Actual rooms | Actual memberships | Actual audit events | Message rows | Report elapsed ms | Command ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `admin-query-100-v3.json` | 100 | 1,000 | 1,148 | 0 | 1,801.1016 | 2,270.8854 |
| `admin-query-1000-v2.json` | 1,000 | 10,000 | 2,434 | 0 | 4,134.9294 | 4,479.6530 |
| `admin-query-10000-v2.json` | 10,000 | 100,000 | 15,292 | 0 | 26,298.6167 | 26,634.1041 |

Each has mixed platform/tutor ownership, lifecycle, visibility and eligibility; one deep history contains 1,001 seeded audit events. Memberships are inserted under normal admission rules before the relevant lifecycle/eligibility changes. Tutor owners consume a capacity slot, and platform drafts have zero ordinary memberships. Constraints/triggers remain enabled in origin mode, with zero disabled triggers or unvalidated constraints. All reports record zero private push/email jobs, no provider calls, successful owned schema/pool cleanup and successful rollback of plan-only writes.

Measured operation latency in milliseconds is **p50 / p95** across five sequential warm samples. Initial overview, name-sort and keyset rows have one sample after `ANALYZE`, shown as one value. These are whole repository operation timings, including current authority/transaction work, not just the SQL plan time.

| Operation | 100 rooms / 1k memberships | 1k rooms / 10k memberships | 10k rooms / 100k memberships |
| --- | ---: | ---: | ---: |
| Initial overview, one sample | 29.331 | 33.608 | 74.693 |
| Summary statistics | 9.287 / 10.234 | 9.805 / 11.596 | 12.600 / 13.599 |
| Room list | 11.838 / 16.593 | 15.873 / 17.682 | 54.662 / 64.639 |
| Filtered list | 10.824 / 15.167 | 12.014 / 13.760 | 21.412 / 29.459 |
| Name search | 11.085 / 11.637 | 13.014 / 14.028 | 29.423 / 37.661 |
| Subject search | 11.557 / 12.904 | 14.206 / 14.834 | 40.697 / 47.993 |
| Owner search | 10.214 / 11.639 | 11.862 / 12.692 | 19.798 / 22.879 |
| Owner-unavailable filter | 10.182 / 10.841 | 11.951 / 12.770 | 18.873 / 21.410 |
| Membership summary | 11.628 / 12.594 | 11.803 / 12.260 | 13.149 / 16.924 |
| Room details | 13.569 / 16.565 | 12.893 / 14.714 | 15.462 / 16.074 |
| Audit history | 12.443 / 15.430 | 12.204 / 14.805 | 12.564 / 14.798 |
| Name sort, one sample | 12.751 | 16.936 | 47.055 |
| Room keyset, one sample | 12.469 | 14.671 | 48.884 |
| Audit keyset, one sample | 13.004 | 12.003 | 15.421 |
| Configuration update | 16.583 / 18.719 | 14.183 / 14.699 | 14.584 / 16.545 |

Exact administrator invocations were:

```sh
node --import tsx benchmarks/chat-room-administration.ts --output dist/ts-chat-002/admin-query-100-v3.json
node --import tsx benchmarks/chat-room-administration.ts --rooms 1000 --memberships 10000 --high-load --max-rooms 1000 --max-memberships 10000 --output dist/ts-chat-002/admin-query-1000-v2.json
node --import tsx benchmarks/chat-room-administration.ts --rooms 10000 --memberships 100000 --high-load --max-rooms 10000 --max-memberships 100000 --output dist/ts-chat-002/admin-query-10000-v2.json
npm run chat:benchmark -- --output dist/ts-chat-002/query-plans-v1.json
```

The required existing foundation benchmark also passed on 1,000 accounts, 20 rooms, 2,000 memberships and 5,000 messages (2,500 in its hot history). It produced 77 passing plans, zero private notification jobs and successful cleanup; report elapsed 14,269.9512 ms, command 14,885.1657 ms. Its intentionally seeded message rows exercise existing chat histories; administrator reports create and load no message bodies.

Environment: Node `v24.10.0`, PostgreSQL 17.12; an owned 2-CPU/512-MiB database container, 64-MiB shared buffers and 2-MiB work memory. Administrator measurement limits were pool 4 plus one control connection, 2s connection timeout, 10s statements, batches at most 1,000 rows, 10-minute total, 512-MiB controller RSS and at least 512-MiB host free memory. Observed controller RSS maxima were 124,669,952 / 109,195,264 / 107,130,880 bytes. The host exposes 12 logical CPUs and 68,376,317,952 bytes RAM; these host figures do not increase the database cap. Five warm samples, a local synthetic distribution and no HTTP/concurrent-user workload do not establish production scalability or cold-cache performance.

## 28. Query plan findings

Each selected administrator report contains 34/34 passing `EXPLAIN (ANALYZE, BUFFERS)` plans: 102 administrator plan observations plus 77 foundation plans. These are plan observations, not distinct unit tests. Exported plans contain allowlisted numeric metrics and relation/index names, without private parameters, raw identifiers, SQL or bodies.

At 10,000 rooms, the statistics plan's sequential aggregate took 3.419 ms over 10,000 actual room rows. The ordinary list plan took 43.691 ms and the initial list plan 43.713 ms; filtered listing took 8.557 ms, name search 17.446 ms, owner search 6.336 ms and subject search 28.666 ms. Sequential/hash/sort work over the representative room set is reported honestly; these plans do not mean only 25 underlying rows were examined. No additional index was justified by these bounded local measurements.

Result/audit pages return at most 25 rows, with a 26th cursor sentinel. Membership counts are SQL aggregates and bounded page lookups, not complete membership-list retrieval or one application query per room. List operations retained eleven SQL statements per operation including shared current-authority/session checks, independent of the returned room count. Detail/membership/audit work is similarly bounded. The deep-audit limit plan returned 26 rows in 0.259 ms and its next-page plan in 0.142 ms; index scans and memoized safe actor lookups were observed. Existing member-count bitmap/index plans were used without loading messages.

All selected administrator plans recorded zero temporary written blocks. Reads perform the canonical necessary authority/room locking but no room-wide writes; there is no message-history query on the administrator read path. Plan-only configuration/audit writes ran inside a rollback and were verified not to change the five real committed update audits or configuration state. Benchmarks preserved normal triggers/constraints and did not disable safeguards to obtain timings.

## 29. Security review findings

Review covered server authority on each page/read/write; current session, role and ban state; cross-session retained forms; private room concealment; ownership and patch allowlists; confirmation; lifecycle/owner/safeguarding policy; body bounds and cancellation; SQL parameterization; bounded queries; optimistic concurrency; capacity races; durable idempotency; and atomic audits. The 45 HTTP tests, 36 domain tests, nineteen administrator PostgreSQL records and three browser sequences passed. Source proof confirms no dependency, prior migration or historical handover rewrite.

| Severity | Finding and resolution | Current evidence |
| --- | --- | --- |
| P1, resolved | Initial `RealtimeProvider` account bootstrap emits `revalidate`; the first boundary implementation unconditionally reloaded the current document, producing an intermittent reload loop. Current matching-scope checks keep mounted children, synchronously hide/inert while checking, unmask without navigation and fence obsolete checks with generation/abort state. A suspension latch prevents routine focus checks from revealing content during a pending sign-out. | Failed development runs retained; K verifies same URL/time origin/DOM field/input in three final passes; H/I/L passed after the fix |
| P1, resolved | A locked recovery destination could otherwise bypass activation expiry/owner/supervised eligibility. Canonical status permission now checks both active and locked destinations. | Current domain/PostgreSQL expiry, unsupported audience and owner-unavailable tests passed |
| P2, resolved | Pre-validating creation expiry at current time could reject a legitimate durable retry after the original room expired. Structural normalization precedes replay lookup; only a new create validates current time. | New expired request creates zero rows; original expired replay returns one original room/audit; HTTP and PostgreSQL tests passed |
| P2, resolved | Repeated RSC bootstrap could charge the same request more than once. React request-local memoization deduplicates the page helper, preserving uncached independent repository authority checks and the unchanged 120-read/30-write per-minute limits. | Three final browser passes; source review; no shared/public cache |
| P3, bounded artifact | CSS 200% zoom retains desktop breakpoints and crowds table headers. The separate 720 × 500 CSS viewport/density-2 approximation passed with CSS zoom 1, no page-level overflow and an unclipped confirmation. This bounds the CSS zoom observation without claiming native browser-chrome zoom certification. | Four CSS zoom and five selected measured reflow captures; both one-test exercises passed |
| P3, remaining normalization difference | The API URLSearchParams parser skips an empty duplicate before a nonempty value, so `ownership=&ownership=tutor` normalizes to tutor, while an SSR array is rejected. Values remain allowlisted/parameterized and current authority is independently enforced; no authorization or SQL injection bypass was identified. | Independent read-only source/diff review; documented without a product change after freeze |

No identified P0/P1 remains open in the administrator implementation. The initial revalidation reload loop and locked-restoration eligibility defect were resolved and current regressions passed. All nine private-browser commands, the measured reflow approximation and exact teardown completed successfully against unchanged frozen product source. The closing complete-diff/file/link review and consolidated evidence checker follow this document regeneration and establish their own final audit results. This is not a blanket security or accessibility certification.

## 30. Outstanding limitations

The completed local evidence supports independent senior review before TS-CHAT-003. Remaining product boundaries are intentional: no production deployment, cold-cache guarantee, native browser-chrome zoom certification, formal WCAG compliance or production scalability claim is made. The P3 header-crowding observation belongs to CSS zoom retaining desktop breakpoints; the separate measured viewport/density reflow approximation passed without overflow or clipping. A remaining P3 parser inconsistency accepts an empty-then-nonempty duplicate API query value while SSR arrays are rejected; allowlisting, parameterized SQL and administrator authority remain intact. Some original captures show a client Sign In navigation state beside server-authorized content; the frame does not establish whether readiness or a client session failure/limit caused it. The separate reflow exercise required stable Sign Out and retained sanitized session HTTP counts. Closing file/link reviews and consolidated evidence verification run after this handover regeneration; their reports, rather than this helper, confirm those audit outcomes.

Full chat participation, public navigation, group transport, message moderation, full membership management and live occupancy remain subsequent-ticket scope. Existing historical realtime capacity and multi-instance limitations remain applicable unless independently resolved. No ordinary database, environment file, real account, provider, Railway service, normal container, commit, push or deployment was changed. Exact owned container/anonymous-volume teardown is complete, with normal resources preserved and zero database operations after stop; see section 23.

## 31. Manual testing instructions

Apply pending migrations with `npm run db:migrate`, sign in through `/account`, then open **Dashboard → Administration → Manage chat rooms**. Use the existing explicit administrator grant procedure for a real local administrator; never silently promote a real account or seed production rooms. The [administrator guide](chat-room-administration.md#testing-and-manual-verification) describes guarded fictional fixtures, the three-run command sequence and UTC/validation behavior.

For initial community setup, create General Chat, Mathematics, Science, English and Exam Preparation as drafts with public visibility and eligible-adult audience. Create Tutors' Lounge as a draft with public eligible discovery and **Verified adult tutors** audience. Review rules, posting policy, capacity and expiry, then publish each deliberately. The audience remains authoritative; no room creates memberships or a moderation team automatically. Choose private/approval visibility only after the separate admission workflow is available and reviewed.

For independent senior review, verify ordinary-role concealed access, direct operations, role revocation, duplicate retry, two-session conflict, lock/suspend/archive/restoration and preservation of independent restrictions. The recorded current checks cover all fourteen states, six widths and keyboard focus behavior. Section 19 distinguishes the passing CSS zoom and measured viewport/density reflow exercises from native browser zoom. Current execution and exact cleanup records are closed; independent senior acceptance remains the next review activity.

## 32. Acceptance criteria evidence matrix

All 45 local ticket acceptance criteria below have passing supporting implementation/execution evidence. The complete current private-browser regressions confirm AC-038, the administration guide and this populated handover satisfy AC-044, and the resolved security findings/current validation support AC-045 readiness for independent senior engineering review. Closing automated file/link reviews and consolidated evidence verification follow this regeneration and carry their own outcomes. These local criteria do not assert production deployment or capacity certification.

| Criterion | Required behavior | Executed evidence | Status |
| --- | --- | --- | --- |
| AC-001 | Administrator dashboard access | Browser A ×3 | PASS |
| AC-002 | Ordinary member data denied | Browser B ×3; domain/HTTP auth | PASS |
| AC-003 | Direct routes protected | Browser B ×3 | PASS |
| AC-004 | Direct mutations protected | Browser B/L/M ×3; HTTP security | PASS |
| AC-005 | Immediate role revocation | Browser L ×3; PostgreSQL authority | PASS |
| AC-006 | Real PostgreSQL overview | Browser A ×3; PostgreSQL list | PASS |
| AC-007 | Accurate statistics | Browser A ×3; aggregate tests | PASS |
| AC-008 | Accurate active counts | PostgreSQL aggregates/membership cases | PASS |
| AC-009 | Search | Browser J ×3; PostgreSQL query | PASS |
| AC-010 | Filters | Browser J ×3; PostgreSQL query | PASS |
| AC-011 | Stable sorting/pagination | Browser J ×3; precise keyset tests | PASS |
| AC-012 | Platform creation | Browser C/M ×3; PostgreSQL create | PASS |
| AC-013 | Save draft | Browser C ×3 | PASS |
| AC-014 | Draft ordinary access denied | Browser C ×3; corrective regressions | PASS |
| AC-015 | Valid publication | Browser D ×3; PostgreSQL lifecycle | PASS |
| AC-016 | Private remains private | Browser M ×3; PostgreSQL publish | PASS |
| AC-017 | No duplicate creation | Browser M ×3; durable retry/race tests | PASS |
| AC-018 | Configuration editing | Browser E ×3 | PASS |
| AC-019 | Immutable ownership | Browser E/M ×3; strict validators | PASS |
| AC-020 | Capacity floor | PostgreSQL reduction/admission races | PASS |
| AC-021 | No supervised activation | Current domain/PostgreSQL policy | PASS |
| AC-022 | Lock/unlock | Browser G ×3 | PASS |
| AC-023 | Suspend | Browser H ×3 | PASS |
| AC-024 | Tutor cannot reverse suspension | Browser H ×3; domain hierarchy | PASS |
| AC-025 | Restore suspension | Browser H ×3 | PASS |
| AC-026 | Archive/restore | Browser I ×3 | PASS |
| AC-027 | Restrictions survive restoration | Browser H/I ×3; PostgreSQL layers | PASS |
| AC-028 | Expired activation denied | Active/locked policy and PostgreSQL cases | PASS |
| AC-029 | Ineligible owner activation denied | Current owner/lifecycle PostgreSQL cases | PASS |
| AC-030 | Tutor metadata oversight | Browser N/O ×3 | PASS |
| AC-031 | No automatic message access | Browser O ×3; narrow projection tests | PASS |
| AC-032 | Appropriate transactional audit | Browser M ×3; PostgreSQL audit | PASS |
| AC-033 | Audit failure rollback | PostgreSQL create/update failure injection | PASS |
| AC-034 | Stale overwrite denied | Browser K ×3; PostgreSQL CAS | PASS |
| AC-035 | Accessible preserved validation | Browser F/K ×3; inspected validation/conflict captures | PASS |
| AC-036 | Responsive layouts | Browser N ×3, six widths; inspected captures | PASS |
| AC-037 | Keyboard and dialogs | Browser N ×3; CSS zoom focus/bounds exercise | PASS |
| AC-038 | Private messaging unaffected | Messaging unit/DB/browser regressions | PASS |
| AC-039 | TS-CHAT-001A preserved | Current 183-record chat PostgreSQL suite and source proof | PASS |
| AC-040 | Three browser passes | Section 25, three actual 16/16 runs | PASS |
| AC-041 | Unit/integration checks | 1,456 unique unit and 519 PostgreSQL records, sections 22–23 | PASS |
| AC-042 | Types/builds | All thirteen final source commands, section 26 | PASS |
| AC-043 | Representative performance | Three selected datasets, 102 admin and 77 foundation plans | PASS |
| AC-044 | Documentation complete | Guide and final handover review | PASS |
| AC-045 | Independent senior review ready | Final source/evidence/limitations review | PASS |

## 33. Recommendation on readiness for TS-CHAT-003

**Ready for independent senior engineering review before TS-CHAT-003.** The implementation has passed current prerequisite, authority, persistence, lifecycle, concurrency, privacy, build, three consecutive administrator-browser, all nine private-browser, measured query and zoom/reflow-approximation gates. Exact owned resource teardown passed with normal resources preserved. Identified P1 boundary revalidation and locked-restoration defects are resolved, no known P0/P1 is deferred, and all 45 local ticket criteria have supporting evidence. The closing file/link reviews and consolidated evidence checker run after this document regeneration; their result files establish the final audit outcome. Independent senior approval and any production deployment/capacity decision remain separate.