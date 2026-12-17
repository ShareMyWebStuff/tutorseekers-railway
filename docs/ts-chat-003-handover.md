# TS-CHAT-003 — Tutor Chat Room Creation and Management

**All required implementation, test, build, performance, visual and cleanup executions are complete; all 48 acceptance criteria are PASS.** Source-v3 passed thirteen unit/type/build commands, three consecutive tutor runs of 20/20 and administrator regression 16/16. PostgreSQL coverage passed 208 chat/269 messaging/67 realtime records; all nine private browser aliases passed 193 records. All five performance workloads passed with measured plans. Actual visual review covers 39 earlier images plus four current-build follow-ups, retaining exact provenance. Exact task teardown passed. The final file/link reviews and consolidated file-only evidence check run after this documentation freeze; their artifact locations are recorded below without claiming an unexecuted check passed. Historical results are not counted as current executions. No deployment or automatic account verification is implied.

## 1. Executive summary

TS-CHAT-003 implements eligible tutors' own-room creation and management: dashboard entry, owner-scoped overview/statistics, private drafts/publication, configuration, canonical lifecycle and minimal suspension presentation. Current session, protected ownership, eligibility and versions remain authoritative at every server operation. Migration 020 adds separate durable tutor request/rate state; shared helpers retain explicit administrator/tutor authority boundaries. Current source-v3 passed thirteen source checks, three consecutive tutor suites and administrator regression. PostgreSQL coverage totals 544 records, private browser regressions total 193 records, and five analyzed performance workloads passed after the measured statistics correction. Actual images and exact cleanup passed with stated limits. All48 criteria are evidenced below; the recommendation is independent senior review before TS-CHAT-004. General discovery, invitations, approval workflows, live group messaging and video lessons remain future work.

## 2. Starting Git commit

Starting commit: `bf090cfba601e8dd3783fe928b0ccc388cf12430`, `main`, `feat(chat): administrator chat room management`. Initial Git inspection showed a clean tree. HEAD/branch remain unchanged. Recorded inventory is 45 new/21 modified files, no deletions, unchanged dependencies/lockfile, preserved migrations001–019 and historical handovers. Baseline comparison allows only the observed CRLF/LF checkout difference in `001_auth.sql`; no SQL content change is accepted. The post-execution source check passed exact578 raw files/SHA14d15e24…/sealed build. Closing file/link artifact generation follows this documentation freeze; no commit, push or deployment is part of the task.

## 3. Prerequisite verification

Repository review covered the full ticket, applicable AGENTS instructions and installed Next.js guides, migrations017–019, canonical tutor eligibility, protected ownership, compulsory owner membership, durable restrictions, room versions, transaction helpers and administration. Ordinary locks and platform suspension remain distinct. The208-record chat PostgreSQL collection verifies current foundations/corrections/admin/tutor and populated-upgrade assertions, including same-identity request isolation. Current administrator browser passed16/16 with five exact source/build checks around the room phase; all nine private aliases passed193 records. Historical passes are context only.

## 4. Architecture decisions

`createTutorRoomRepository` owns tutor eligibility, protected ownership and safe projections. `createChatRoomTutorApi` supplies bounded HTTP; `getChatRoomTutorService` resolves actual Better Auth actors, and `requireChatRoomTutor` deduplicates only the render-request bootstrap. Each repository operation reloads current authority. Mutations reuse canonical transaction helpers, permissions, locks and validators. Owned management does not reuse ordinary discovery. Suspended summaries use an explicit separate projection without weakening `canManageRoom`. No new ORM, auth system, external service, production database or infrastructure is introduced. Source/security findings are recorded in section34; file-only closing checks follow document freeze.

## 5. Shared component changes

Shared UI modules under `src/components/chat-rooms/` provide configuration fields, UTC/form helpers, status/availability presentation, accessible confirmation and the original-document session boundary. Administrator compatibility exports/layout remain. Shared server modules provide strict transport/confirmation, safe configuration projection/sort/cursor codecs and namespaced HMAC primitives, with no administrator mode or tutor authority. Administrator HMAC tag/cursor wire format and current database checks are preserved. Untouched canonical expiry retains exact precision; benign revalidation preserves controlled input. Global/scoped units, types/builds, three tutor suites, administrator16/16 and all193 private-browser records passed after these shared changes.

## 6. Files created

Recorded inventory is **45 new files**, with no deletion. `review-files-development-v1.log` supplies this exact list; the closing `final-file-review-v1.log` is generated after this documentation freeze. Ignored evidence/helpers and private credentials are outside committed source.

```text
benchmarks/chat-room-tutor-management.ts
db/migrations/020_chat_room_tutor_requests.sql
docs/ts-chat-003-handover.md
docs/tutor-room-management.md
src/app/api/tutor/chat-rooms/[roomId]/route.ts
src/app/api/tutor/chat-rooms/[roomId]/status/route.ts
src/app/api/tutor/chat-rooms/authority/route.ts
src/app/api/tutor/chat-rooms/route.ts
src/app/tutor/chat-rooms/[roomId]/edit/page.tsx
src/app/tutor/chat-rooms/[roomId]/page.tsx
src/app/tutor/chat-rooms/error.tsx
src/app/tutor/chat-rooms/loading.tsx
src/app/tutor/chat-rooms/new/page.tsx
src/app/tutor/chat-rooms/not-found.tsx
src/app/tutor/chat-rooms/page.tsx
src/components/chat-rooms/confirm-dialog.tsx
src/components/chat-rooms/form-fields.tsx
src/components/chat-rooms/form-utils.ts
src/components/chat-rooms/presentation.tsx
src/components/chat-rooms/session-boundary.tsx
src/components/chat-tutor/lifecycle-controls.tsx
src/components/chat-tutor/room-detail.tsx
src/components/chat-tutor/room-form.tsx
src/components/chat-tutor/room-overview.tsx
src/components/chat-tutor/session-boundary.tsx
src/lib/chat-rooms/management-http-validation.ts
src/lib/chat-rooms/management-http.ts
src/lib/chat-rooms/management-scope.ts
src/lib/chat-rooms/management-shared.ts
src/lib/chat-rooms/tutor-api.ts
src/lib/chat-rooms/tutor-presentation.ts
src/lib/chat-rooms/tutor-repository.ts
src/lib/chat-rooms/tutor-scope.ts
src/lib/chat-rooms/tutor-service.ts
src/lib/chat-rooms/tutor-types.ts
src/lib/chat-rooms/tutor-validation.ts
tests/browser/chat-tutor-browser-fixture.ts
tests/browser/chat-tutor-browser.test.ts
tests/chat-room-form-utils.test.ts
tests/chat-tutor-api.test.ts
tests/chat-tutor-benchmark.test.ts
tests/chat-tutor-domain.test.ts
tests/integration/chat-tutor-boundaries.test.ts
tests/integration/chat-tutor-idempotency-isolation.test.ts
tests/integration/chat-tutor-management.test.ts
```

## 7. Files modified

The same inventory records **21 modified files**, for **66 total changed/added files**. Dashboard gains the server-resolved tutor entry; auth return adds only an allowlisted teaching-rooms destination. Package/TypeScript changes expose/cover tutor checks and serialize existing messaging PostgreSQL files without removing assertions. The fictional manifest preserves existing keys/IDs and refusal rules, adding the second verified owner and eligibility controls. Historical handovers and the lockfile remain unchanged in the recorded source proof.

```text
README.md
docs/chat-room-administration.md
docs/chat-rooms.md
package.json
scripts/lib/local-chat-room-fixture.ts
shared/auth-return.ts
src/app/dashboard/page.tsx
src/components/chat-admin/confirm-dialog.tsx
src/components/chat-admin/form-utils.ts
src/components/chat-admin/presentation.tsx
src/components/chat-admin/session-boundary.tsx
src/lib/chat-rooms/admin-api.ts
src/lib/chat-rooms/admin-http-validation.ts
src/lib/chat-rooms/admin-repository.ts
src/lib/chat-rooms/admin-scope.ts
src/lib/chat-rooms/admin-types.ts
src/lib/chat-rooms/admin-validation.ts
tests/chat-seed.test.ts
tests/integration/chat-migration.test.ts
tests/messaging-email-auth-return.test.ts
tsconfig.chat.json
```

## 8. New pages

| Route | Purpose | Verification |
| --- | --- | --- |
| `/tutor/chat-rooms` | My Teaching Rooms | Implemented; three complete 20/20 browser suites passed |
| `/tutor/chat-rooms/new` | Create a teaching room | Implemented; three complete 20/20 browser suites passed |
| `/tutor/chat-rooms/[roomId]` | Owned management or minimal suspended summary | Implemented; three complete 20/20 browser suites passed |
| `/tutor/chat-rooms/[roomId]/edit` | Owned eligible configuration | Implemented; three complete 20/20 browser suites passed |

## 9. New HTTP operations

The implemented HTTP contract is covered by the 55 tutor API cases within the passing 360 chat/1,584 global unit records:

| Method and endpoint | Request / result |
| --- | --- |
| `GET /api/tutor/chat-rooms` | Strict owned search/status/visibility/sort/cursor/limit; `{statistics,page}`, at most 20 rooms |
| `GET /api/tutor/chat-rooms/authority` | Optional known `roomId`; `{authorized:true,scope,roomKind?}`, with no room version/configuration |
| `POST /api/tutor/chat-rooms` | `{requestId,...validatedTutorFields,status:draft\|active}`; `{room,idempotent}`, 201 new / 200 replay |
| `GET /api/tutor/chat-rooms/[roomId]` | `{room}` with the manageable detail or exact five-key suspended summary |
| `PATCH /api/tutor/chat-rooms/[roomId]` | `{expectedVersion,patch,confirmedSignificant?}`; `{room}` after current ownership/configuration/CAS checks |
| `POST /api/tutor/chat-rooms/[roomId]/status` | `{expectedVersion,status,confirmed:true}`; `{room}` after canonical lifecycle checks |

Mutations require current `X-Chat-Tutor-Scope`, trusted origin, UTF-8 JSON bounded to 64 KiB and a five-second receive deadline. Responses use private `no-store`, Cookie variation and `nosniff`. Errors contain only `{error:{code,message,fieldErrors?}}`: 400 invalid/confirmation, 401 authentication/scope, 403 current eligibility/known suspended mutation, 404 concealed foreign/platform/missing room, 409 version/capacity/request conflict, 429 plus actual Retry-After, 413 oversized, 415 unsupported content type and safe 503 temporary failure. Wrong methods return 405. Current repository authority remains independent of scope or client presentation.

## 10. Tutor eligibility

Every tutor operation requires a valid current session, current Tutor role, confirmed adult age, verified tutor status, enabled messaging and no applicable restriction/ban. Canonical eligibility rejects role-only and missing-profile/age claims. Registration does not automatically verify, mark adulthood or enable messaging. Dashboard eligibility is freshly server-resolved; ineligible tutors receive an explanation while students/guardians/administrators receive no tutor-management controls. Unit/chat PostgreSQL eligibility checks and all three complete tutor browser suites passed, including actual verification loss and nontutor separation.

## 11. Ownership enforcement

Every repository read/mutation matches `ownershipType=tutor` and the current protected owner identity. Ordinary membership elsewhere never establishes ownership. Foreign/nonexistent/platform resources use consistent concealed responses without private names, status, capacity or existence. Owner/creator are assigned from the actual actor, and client ownership/account/authority fields are rejected. Admin and tutor routes remain separate. Unit/208-record PostgreSQL boundary checks and browser A/C/L across all three complete runs passed; membership in another tutor's private room never entered the owned list or permitted direct mutations.

## 12. Session-bound form protection

Tutor scope is a server HMAC over the authenticated identity/session using a separate domain from administration. Current session/eligibility and room restrictions are rechecked independently. Browser O passed in all three complete runs: the original A element/unsaved value survives an actual same-session revalidation, a genuine second tab signs out and signs in B, the prior A element/marker is hidden/disconnected/inert, and old scope returns 401 with no created room. A legitimate fresh blank B form is allowed. The successful B login is never repeated to recover a throttled session GET; only actual Retry-After permits a bounded reload of that newly authenticated dashboard page. Browser N's actual verification loss also passed without mutation. No protected data is persisted to local storage/shared caches.

## 13. Room creation

Private and draft are the implemented defaults. Explicit publication preserves visibility and requires deliberate confirmation. Canonical creation commits the room, protected owner/creator, exactly one compulsory active owner membership, request record and audits atomically. No students/guardians are enrolled automatically. The owner consumes one capacity slot, including in drafts, and cannot leave that compulsory membership. PostgreSQL verifies atomic success and membership/audit failure rollback. Browser E/F/G/P passed in all three complete runs, covering refresh persistence, private/public publication and exactly one owner after a lost successful response/retry.

## 14. Room configuration

Permitted fields are name, description, subject, education level, visibility, audience, posting mode, capacity, rules and UTC expiry. Central tutor capacity is 30 default/100 maximum; the owner is included and active membership is the transactional lower bound. Supported posting modes include owner-only. Unsupported supervised audiences remain unavailable. Ownership, creator/time, membership/history boundaries and sequences remain immutable. Broader visibility/posting, audience changes, capacity reductions and near-term expiry require confirmation. Shared controls preserve exact untouched canonical expiry during unrelated edits. Unit/HTTP/PostgreSQL validation and browser H/I/Q across three complete runs passed, including retained valid/unsaved input after validation and conflict.

## 15. Room lifecycle

Canonical owner matrix: draft → active/archive; active → locked/archive; locked → active/archive; archived → active when eligible; suspended → no tutor transition. Every mutation revalidates current owner, eligibility, version, expiry and supported policy. Ordinary locked status has no administrator-provenance layer; an eligible owner may canonically unlock it. Platform suspension remains reserved. Unit/PostgreSQL lifecycle checks and browser J/K passed in three complete runs. Actual archive/restore retained message rows, memberships and independent restrictions, including the administrator-imposed ban.

## 16. Administrator suspension protection

`canManageRoom` is unchanged. A separate owner-safe suspended projection contains exactly `kind,id,name,status,availability`, withholding configuration, version, membership counts, actions and administrative information. Suspended list entries have no Manage/Edit links; detail and edit URLs show only the safe name/status explanation. Authority probes compare current manageable/suspended kind and conceal stale presentation before fresh navigation. API/PostgreSQL checks and browser M passed in three complete runs: actual administrator suspension defeated the open tutor request with 403, left configuration unchanged and returned only the safe summary. Current-build image14 confirms the spacing fix without exposing hidden controls/data.

## 17. Safeguarding behaviour

Adult eligibility, tutor verification, individual blocks, durable authority floors, independent membership restrictions and voluntary-departure rules remain canonical. The tutor-owner audience exception remains available for adult-student/guardian rooms, without a supervised exception. Restoration does not reactivate banned/removed members or reset generations/history. Owning/joining grants no unrelated private-message permission. Final chat correction/PostgreSQL coverage passed; remaining private messaging/realtime regressions are pending.

## 18. Database migration

Additive `020_chat_room_tutor_requests.sql` supplies separate `chat_room_tutor_create_request` and `chat_room_tutor_rate_limit` tables, revokes PUBLIC access and adds no function or realtime/notification grant. Prior migrations 017/018/019 remain unchanged. Apply with `npm run db:migrate` on the explicitly intended connection. The final 208-record chat PostgreSQL suite passed clean fixture migrations, populated 019→020 preservation, integrity/trigger behavior and positive restricted-writer grants with denied sensitive reads. No production principal is automatically created or broadened.

## 19. Creation idempotency

Stable actor-scoped request UUIDs protect one logical attempt. Identical current-authority retries return the existing current safe result; changed reuse conflicts. Different tutors/administration remain isolated, including the same protected identity after an explicit synthetic role change. Duplicate/parallel requests create one room, compulsory owner membership and logical creation audit. New expired requests fail; authorized identical expired retries do not reactivate rooms. Authority-loss replays disclose nothing; a now-suspended result is minimal. Unit/PostgreSQL request/concurrency checks and three complete browser runs passed. Browser P commits through the actual server, loses its successful response, then retries the same UI request and verifies one room, one owner and one creation audit. O verifies old-session requests cannot create for B.

## 20. Rate limiting

Tutor budgets use separate durable state from administrator/private messaging budgets. Defaults are 60 reads/10 writes per 60 seconds; repository configuration is independently bounded to maximum 120 reads/30 writes. HTTP `429` exposes actual Retry-After. Current authority is checked before budget/data operations. Tests retain per-account contexts and honour only actual observed deadlines; they never clear/elevate budgets or add arbitrary readiness sleeps. Safe navigation retry is bounded and occurs before form entry; stale mutations are not silently replayed as new logical work. Final API/PostgreSQL budget/separation checks passed. No commercial quota is introduced.

## 21. Audit behaviour

Canonical transactional audits record creation, compulsory owner establishment, publication, configuration and lifecycle changes using the actual protected actor. Failed audit insertion rolls back room/member/request state; retries/no-ops add no duplicate logical event. Tutor DTOs expose no administrator-only audit records, incident data, emails, credentials or message content. Unit/PostgreSQL rollback/audit/projection checks passed. All three browser P/S cases passed: lost-response retries retained one logical audit, and actual SSR/HTTP/visible payloads excluded seeded private message content, protected owner/creator/actor IDs and personal read positions/emails while leaving memberships unchanged.

## 22. Concurrency protection

Expected room versions fence edits/status changes. Administrator-first and independent-session edits reject stale changes without overwrite. Capacity/count checks serialize with admissions under canonical room locking; typed capacity failures write no configuration/audit. Current suspension/eligibility loss defeats retained authority before persistence. Unsaved input remains mounted for ordinary validation/conflicts and benign same-session revalidation; uncertainty conceals protected content. Distinct-session PostgreSQL races and three complete browser M/N/O/Q cases passed. The actual administrator edit wins, stale tutor PATCH returns 409, and the tutor's unsaved value remains intact without overwriting newer stored configuration.

## 23. Accessibility verification

Browser scenario S checks keyboard-operable controls, named/described dialogs, initial dialog focus, Tab/Shift-Tab containment, Escape/return focus and horizontal overflow. Validation/conflict scenarios check accessible errors and preserved input. All three restarted source-v3 suites passed these checks as part of 20/20 complete runs. The actual visual review covers 39 earlier PNGs plus four current-build follow-ups, with limitations below. Reflow uses a context-owned 720×500 CSS viewport at density two and CSS zoom one. No native browser chrome zoom, real screen-reader exercise, numeric contrast audit or formal WCAG certification is claimed.

## 24. Responsive design evidence

The browser suite captures overview/create/dialogs at 320, 375, 768, 1024, 1440 and 1920px, reusing bounded pages across widths. All **39 source-v2 first-run PNGs were viewed**: eighteen required states, six overview/create/dialog widths and four reflow views. Four actual current-build round1-v2 images were also viewed: create, suspended room, mobile management and reflow lock dialog. The reviewer compared both 578-file manifests and found only the browser-fixture change; all other 577 files, including product/UI, are identical. Earlier coverage remains explicitly tied to the old build, and current follow-up is four images rather than another 39-image review. Detail captures exist at 320/1440px plus 720-CSS-pixel reflow, with no separate 375/768/1024/1920 detail PNGs; automated detail/dialog overflow checks still exercise those widths. Overview viewport pictures omit lower cards/pagination. Density-two tall overviews/dialogs use viewport captures to avoid raster seams. The spacing fix is visible in both actual review sets, with no new visual defect observed.

## 25. Screenshot locations

Default ignored directory: `dist/chat-tutor-browser/screenshots/`; each executed run should set a separate `CHAT_TUTOR_BROWSER_SCREENSHOTS` directory below workspace `dist`.

| Required state | Reviewed filename |
| --- | --- |
| Eligible dashboard | `01-eligible-tutor-dashboard-1440.png` |
| Unverified dashboard | `02-unverified-tutor-dashboard-1440.png` |
| Owned overview | `03-my-teaching-rooms-1440.png` |
| Empty state | `04-empty-teaching-rooms-1440.png` |
| Mobile overview | `05-mobile-overview-320.png` |
| Create form | `06-create-teaching-room-1440.png` |
| Visibility | `07-visibility-selection-1440.png` |
| Validation | `08-tutor-validation-errors-1440.png` |
| Draft | `09-created-draft-room-1440.png` |
| Active private | `10-active-private-room-1440.png` |
| Edit | `11-edit-teaching-room-1440.png` |
| Lock confirmation | `12-lock-confirmation-1440.png` |
| Archive confirmation | `13-archive-confirmation-1440.png` |
| Platform suspension | `14-administrator-suspended-room-1440.png` |
| Expired | `15-expired-room-1440.png` |
| Conflict | `16-concurrent-edit-conflict-1440.png` |
| Mobile management | `17-mobile-room-management-320.png` |
| Administrator regression | `18-existing-administrator-overview-1440.png` |

All required filenames above were actually viewed under **`dist/ts-chat-003/screenshots/final-tutor-browser-round-1-v1/`**. `visual-review-final-v1.json` records all **39 viewed files**, exact paths/SHA-256/bytes/dimensions and coverage limits. Artifact SHA-256: **`d7627f4f37035b1e3f2c96096243d416ac24902ec54ab64abdddfeeea209cf7e`**. Actual provenance remains source-v2/build `Olre4l6Tv9kqmzlVH7A5_`.

The actual current-build follow-up is **`dist/ts-chat-003/visual-review-final-followup-v2.json`**, SHA-256 **`814d30f9801003a43f3e1b5cd00de919ba56014df58502efeab972e8a1e4e536`**. It records four viewed files from `screenshots/final-tutor-browser-round-1-v2/`: `06-create-teaching-room-1440.png`, `14-administrator-suspended-room-1440.png`, `17-mobile-room-management-320.png` and `zoom-reflow-200-lock-dialog.png`, tied to source-v3/build `jwIE68leE4rVDRONwGy97`. No new visible defect was observed; suspended spacing remains corrected. It verifies the sole fixture delta/all-other-577-file equivalence from the actual manifests without claiming pixel-identical output or re-viewing all older states.

The earlier `visual-review-development-v2.json` retains its 28-image/1024-not-reviewed limitation and original P3 finding; the final visual record supplies the later complete image-directory review. Still images do not prove keyboard behavior, ARIA semantics, native browser zoom, quantitative contrast or full WCAG compliance. The 720×500/density-two/CSS-zoom-one exercise is browser-context emulation, not native Chrome zoom.

## 26. Unit test results

The selected source-v3 global `npm test` run passed **1,584 unique tests** with zero failures/skips/cancellations/TODOs. Its overlapping scoped aliases passed **360 chat**, **544 messaging** and **474 realtime** records; those counts and focused development reruns must not be added to the global total. Earlier source-v1/v2 runs passed the same counts and remain retained under their actual labels. The development checks below also passed with zero failures/skips/cancellations/TODOs.

| Actual command | Evidence label | Passed | Native duration (ms) | Command duration (ms) |
| --- | --- | --- | --- | --- |
| `npm run chat:test` | `development-chat-unit-v1` | 360 | 6325.0802 | 6728.4488 |
| `node --import tsx --test tests/chat-tutor-api.test.ts` | `development-tutor-api-unit-v1` | 55 | 5472.1301 | 5551.6086 |
| `node --import tsx --test tests/chat-admin-api.test.ts tests/chat-room-form-utils.test.ts tests/messaging-email-auth-return.test.ts` | `development-shared-unit-v1` | 53 | 5566.2986 | 5658.9293 |

Evidence is under `dist/ts-chat-003/<label>.log` and `<label>.command.json`. All selected source, database, room/private browser and performance executions passed with zero failed/skipped/cancelled/TODO records; exact cleanup is complete. The source-v3 unit ledger follows. Scoped aliases overlap global tests and are not added to1,584 unique global unit records.

<!-- TS-CHAT-003-ACTUAL-LEDGER-26:START -->
Completed selected command evidence, read from closed `.command.json` metadata and actual final log summaries. All rows below passed. Scoped/development reruns are not additional unique global tests.

| Exact command | Actual outcome | Native duration (ms) | Command duration (ms) | Evidence label |
| --- | --- | --- | --- | --- |
| `npm test` | PASS; 1584/1584 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 41391.5260 | 41802.2260 | `final-unit-v3` |
| `npm run chat:test` | PASS; 360/360 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 6345.8731 | 6700.9211 | `final-chat-unit-v3` |
| `npm run messaging:test` | PASS; 544/544 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 23145.4988 | 23521.9878 | `final-messaging-unit-v3` |
| `npm run realtime:test` | PASS; 474/474 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 9747.1027 | 10134.2753 | `final-realtime-unit-v3` |

Each completed label has `dist/ts-chat-003/<label>.command.json` and `<label>.log`. Only actual completed rows are counted; no historical result is inherited.
<!-- TS-CHAT-003-ACTUAL-LEDGER-26:END -->

## 27. PostgreSQL integration results

The selected PostgreSQL evidence contains **544 records**: corrected source-v2 **208 chat**, plus the completed **269 messaging** and **67 realtime** regression records, all with zero failures/skips/cancellations/TODOs. Chat v2 passed after the correlated statistics correction: native **113036.8620ms**, command **113393.7053ms**. The collection includes the separately added same-protected-identity tutor/administrator request-isolation regression, populated 020 upgrade, restricted-writer grants and ownership/eligibility/concurrency/security coverage. The actual command/duration ledger follows. Private-domain runs retain their actual v1 labels; the isolated tutor statistics/benchmark correction does not relabel those executions.

Source-v1 chat passed 208 records, native **70015.9368ms**, command **70403.3515ms**, before the measured query correction; it remains retained rather than being added as another unique PostgreSQL suite.

The earlier development chat run is retained as **207/207 PASS**, native **62791.4392ms** and command **63181.4485ms**, in `development-chat-db-v2`; it is not added again to unique PostgreSQL coverage.

Coverage includes eligibility/ownership, atomic owner membership, audit rollback, request isolation/retries, capacity/admission races, administrator concurrency, deletion/history and suspended projection. Only guarded disposable loopback databases are used; no mocked SQL substitutes. `messaging:test:db` now uses `--test-concurrency=1` to serialize its existing files for the bounded 512 MiB environment, retaining the existing assertions across all 269 runner records. The actual alias passed as recorded below; this scheduling change does not remove coverage.

<!-- TS-CHAT-003-ACTUAL-LEDGER-27:START -->
Completed selected command evidence, read from closed `.command.json` metadata and actual final log summaries. All rows below passed. Scoped/development reruns are not additional unique global tests.

| Exact command | Actual outcome | Native duration (ms) | Command duration (ms) | Evidence label |
| --- | --- | --- | --- | --- |
| `npm run chat:test:db` | PASS; 208/208 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 113036.8620 | 113393.7053 | `final-chat-db-v2` |
| `npm run messaging:test:db` | PASS; 269/269 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 231187.5453 | 232374.3120 | `regression-messaging-db-v1` |
| `npm run realtime:test:db` | PASS; 67/67 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 30367.4417 | 30723.7163 | `regression-realtime-db-v1` |

Each completed label has `dist/ts-chat-003/<label>.command.json` and `<label>.log`. Only actual completed rows are counted; no historical result is inherited.
<!-- TS-CHAT-003-ACTUAL-LEDGER-27:END -->

## 28. Tutor browser automation results

`npm run chat:test:tutor` exercises nineteen named scenarios A–S plus one parent (twenty runner records). The restarted source-v3 sequence completed **three consecutive 20/20 PASS runs**, zero failures/skips/cancellations/TODOs in each, on the same build/source. The earlier source-v2 sequence passed twice then failed 18/20 in its third run; it is retained and excluded from the fulfilled sequence below. A eligible dashboard; B unverified denial; C nontutor separation; D empty onboarding; E draft/owner; F private publish; G public discovery policy; H edit; I validation; J lock/unlock; K archive/restore; L foreign IDs; M administrator suspension; N verification loss; O actual account switching; P lost-response durable retry; Q administrator-first conflict; R owned search/keysets; S responsive/accessibility/privacy. O runs last because it ends Tutor A's session, avoiding an unnecessary extra Tutor A login.

The retained first development attempt, `development-tutor-browser-v1`, failed: **13 passed/7 failed** runner records (six scenarios plus their parent), zero skipped/cancelled/TODO, native **149844.8073ms** and command **150225.5898ms**. Scenario I encountered an actual Better Auth get-session `429`; N counted hidden preserved React Activity nodes and did not restore synthetic verification on failure, causing later cascades. The harness uses actual Retry-After before at most three safe fresh GET navigations, visible/interactive confidentiality checks, no orphan response promises and `finally` restoration of the fictional profile. No rate budget is raised/reset or arbitrary readiness delay added. The later restarted sequence, including actual second-tab switching/same-DOM revalidation, passed independently below.

The retained second attempt, `development-tutor-browser-v2`, failed: **18 passed/2 failed** records (O plus its parent), zero skipped/cancelled/TODO, native **135069.1139ms** and command **135418.7412ms**. Other scenarios passed, including S/eighteen required captures. O loaded tutor management in its second tab solely to reach Sign Out, encountering the tutor read budget. It now uses public Help, actual authenticated navigation and only observed get-session `429` deadlines. The original A field must be visible before genuine cross-tab sign-out, and old-scope `401`/no-created-room assertions remain. No budget/product policy changes; later restarted runs passed.

The retained third attempt, `development-tutor-browser-v3`, failed: **18 passed/2 failed** records (O plus its parent), zero skipped/cancelled/TODO, native **114042.9839ms** and command **114402.5636ms**. O asserted field visibility immediately after the authenticated secondary Help page mounted. Its realtime provider legitimately broadcasts same-session revalidation; the original boundary was still in **Checking teaching room access…** with its existing form temporarily masked. The actual screenshot shows checking rather than denial, and authority responses were `200` with no authority `429` in that run. The harness now waits for the original tab's actual authority `200`, matching scope and visible same connected field with its unchanged marker before sign-out. Any non-200, including `429`, fails explicitly with sanitized status/deadline/state diagnostics. This is a readiness correction, with no application policy, budget or protected-field assertion weakened. Final acceptance remains pending.

The retained first final-sequence attempt is `final-room-browser-checks-v1.phase.json`, **FAIL**, 18:04:05.452–18:10:17.037 UTC. It ran three source-v2 tutor commands and stopped before administration; the closing source-after check did not run. First run: **20/20 PASS**, native **116202.6980ms**, command **116558.3109ms**. Second: **20/20 PASS**, native **115702.1940ms**, command **116061.2103ms**. Third (`final-tutor-browser-round-3-v1`): **18 passed/2 failed**, native **136977.5871ms**, command **137331.7051ms**, with zero skipped/cancelled/TODO. Tutor B's real sign-in POST succeeded, but its navbar session refresh received actual `429`; fixture `authenticate` waited for Sign Out without observing that throttle. All other scenarios passed. The fixture now observes this page's session responses before POST/redirect, honours actual Retry-After and permits at most four session-readiness attempts with safe reloads only of the newly authenticated dashboard page. It never repeats a successful login or reloads the original A form; stale-scope/marker assertions are unchanged. This fixture-only correction requires a wholly restarted three-pass sequence.

## 29. Three consecutive tutor browser runs

| Run | Exact records | Outcome | Evidence |
| --- | --- | --- | --- |
| 1 | 20/20; zero failures/skips/cancellations/TODOs | PASS; native 116125.5952ms / command 116520.4814ms | `final-tutor-browser-round-1-v2` |
| 2 | 20/20; zero failures/skips/cancellations/TODOs | PASS; native 125047.6131ms / command 125391.8292ms | `final-tutor-browser-round-2-v2` |
| 3 | 20/20; zero failures/skips/cancellations/TODOs | PASS; native 115324.3481ms / command 115681.2754ms | `final-tutor-browser-round-3-v2` |

The restarted controller **`final-room-browser-checks-v2.phase.json` passed**, **18:15:26.502–18:22:08.256 UTC**, on source-v3/build `jwIE68leE4rVDRONwGy97`: three consecutive 20/20 tutor runs, administrator 16/16 and **five successful exact raw-source/build checks**, including the closing check. Each invocation uses fresh schema/secret/listener/accounts. The source stayed SHA-256 `14d15e24b1c68185bac8085105c0cbb581a21cd2497536c5ad744c89476f4d00`, 578 files, no exception; build identity remained unchanged. Earlier successful rounds are excluded from the fulfilled sequence. No arbitrary sleeps or budget resets conceal races. Screenshots are under `dist/ts-chat-003/screenshots/<evidence-label>/`.

<!-- TS-CHAT-003-ACTUAL-LEDGER-29:START -->
Completed selected command evidence, read from closed `.command.json` metadata and actual final log summaries. All rows below passed. Scoped/development reruns are not additional unique global tests.

| Exact command | Actual outcome | Native duration (ms) | Command duration (ms) | Evidence label |
| --- | --- | --- | --- | --- |
| `npm run chat:test:tutor` | PASS; 20/20 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 116125.5952 | 116520.4814 | `final-tutor-browser-round-1-v2` |
| `npm run chat:test:tutor` | PASS; 20/20 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 125047.6131 | 125391.8292 | `final-tutor-browser-round-2-v2` |
| `npm run chat:test:tutor` | PASS; 20/20 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 115324.3481 | 115681.2754 | `final-tutor-browser-round-3-v2` |

Each completed label has `dist/ts-chat-003/<label>.command.json` and `<label>.log`. Only actual completed rows are counted; no historical result is inherited.
<!-- TS-CHAT-003-ACTUAL-LEDGER-29:END -->

## 30. Administrator regression results

Current `npm run chat:test:admin` passed **16/16**, zero failures/skips/cancellations/TODOs: native **41348.8914ms**, command **41700.6750ms**, `final-admin-browser-v1`. It ran after all three tutor suites against the same source-v3/build, followed by the passing raw-source/build check. Existing role separation, session scope, private projection, create/retry, validation/conflicts, lifecycle, membership/restriction preservation, queries, responsive and same-DOM boundary assertions remain in the unchanged browser suite. Current administrator HTTP units and chat PostgreSQL assertions also passed. This is TS-CHAT-003 regression execution, not inherited TS-CHAT-002 evidence.

<!-- TS-CHAT-003-ACTUAL-LEDGER-30:START -->
Completed selected command evidence, read from closed `.command.json` metadata and actual final log summaries. All rows below passed. Scoped/development reruns are not additional unique global tests.

| Exact command | Actual outcome | Native duration (ms) | Command duration (ms) | Evidence label |
| --- | --- | --- | --- | --- |
| `npm run chat:test:admin` | PASS; 16/16 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 41348.8914 | 41700.6750 | `final-admin-browser-v1` |

Each completed label has `dist/ts-chat-003/<label>.command.json` and `<label>.log`. Only actual completed rows are counted; no historical result is inherited.
<!-- TS-CHAT-003-ACTUAL-LEDGER-30:END -->

## 31. Private messaging regression results

**All nine current private-browser aliases passed193 records**, with zero failures/skips/cancellations/TODOs: basic20, live54, recovery24, typing19, presence19, receipts16, push17, email7 and realtime17. Every row below comes from closed successful metadata and its actual final log summary. These were serial TS-CHAT-003 executions on the current source-v3 build, real authentication/fresh disposable schemas and established local fake providers; no real email or push was sent. Historical totals are not substituted. Native and command durations are distinct; exact invocations/labels/timings follow. Source-v3 units and retained database regressions also passed.

<!-- TS-CHAT-003-ACTUAL-LEDGER-31:START -->
Completed selected command evidence, read from closed `.command.json` metadata and actual final log summaries. All rows below passed. Scoped/development reruns are not additional unique global tests.

| Exact command | Actual outcome | Native duration (ms) | Command duration (ms) | Evidence label |
| --- | --- | --- | --- | --- |
| `npm run messaging:test:browser` | PASS; 20/20 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 82017.1946 | 82378.8251 | `regression-messaging-test-browser-v1` |
| `npm run messaging:test:live` | PASS; 54/54 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 485491.9256 | 485847.0538 | `regression-messaging-test-live-v1` |
| `npm run messaging:test:recovery` | PASS; 24/24 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 505251.4499 | 505612.5185 | `regression-messaging-test-recovery-v1` |
| `npm run messaging:test:typing` | PASS; 19/19 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 467627.6790 | 467995.3771 | `regression-messaging-test-typing-v1` |
| `npm run messaging:test:presence` | PASS; 19/19 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 513135.5219 | 513506.7351 | `regression-messaging-test-presence-v1` |
| `npm run messaging:test:receipts` | PASS; 16/16 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 445503.9019 | 445851.6058 | `regression-messaging-test-receipts-v1` |
| `npm run messaging:test:push` | PASS; 17/17 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 210456.7795 | 210813.1558 | `regression-messaging-test-push-v1` |
| `npm run messaging:test:email` | PASS; 7/7 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 75822.1823 | 76161.1443 | `regression-messaging-test-email-v1` |
| `npm run realtime:test:browser` | PASS; 17/17 passed; fail 0, skipped 0, cancelled 0, TODO 0 | 50085.1327 | 50440.7177 | `regression-realtime-test-browser-v1` |

Each completed label has `dist/ts-chat-003/<label>.command.json` and `<label>.log`. Only actual completed rows are counted; no historical result is inherited.
<!-- TS-CHAT-003-ACTUAL-LEDGER-31:END -->

## 32. Production build results

Development `npm run chat:typecheck` passed (`development-chat-types-v1`, command **7763.0521ms**), and the selected development `npm run build` passed (`development-web-build-v4`, command **12414.5705ms**). The earlier v3 build's benchmark `Pool.connect` overload inference error was corrected with an explicit `PoolClient` type before v4. These are development results, not the final frozen-source validation set.

The selected source-v3 phase completed **13/13 PASS** at **2026-12-17 18:15:06.909 UTC**: four unit aliases in section 26 plus lint, global TypeScript, five scoped type checks and both production builds below. The sole functional/test change from v2 is post-login readiness in `tests/browser/chat-tutor-browser-fixture.ts`. Product/runtime, PostgreSQL assertions and benchmark source remain unchanged; retained results keep their actual provenance. Native durations do not exist for ordinary compiler/build commands, so actual process durations/exit zero are recorded without inventing test counts. No failed/skipped/cancelled/TODO record is represented as passing.

Source-v3 was captured at **2026-12-17 18:12:23.463 UTC**, **578 files**, SHA-256 **`14d15e24b1c68185bac8085105c0cbb581a21cd2497536c5ad744c89476f4d00`**, in `final-frozen-source-v3.json`. Actual `final-build-v3.json` records build **`jwIE68leE4rVDRONwGy97`**, sealed **2026-12-17 18:15:22.471 UTC**. The post-teardown raw-source/build check passed unchanged HEAD/main/source/build. The recorded cross-manifest comparison identifies only the named browser-fixture delta; the other577 runtime/test/configuration files are byte-identical. Retained database/performance/visual records keep their actualv2/v1 labels, with formal retained-evidence verification included in the file-only closing checker after document freeze.

Corrected source-v2 was captured **2026-12-17 17:59:08.268 UTC** in `dist/ts-chat-003/final-frozen-source-v2.json`: **578 files**, raw source SHA-256 **`ddbb76af38a239e01b9118618ae184347677c3b7faf2b2394f6411498d121a1c`**. Actual `final-build-v2.json` records Next build **`Olre4l6Tv9kqmzlVH7A5_`**, sealed **2026-12-17 18:01:57.843 UTC**. That build served the completed measurements and first browser-sequence attempt/39-image visual review. The restarted sequence uses the current v3 seal above. Retained evidence keeps its actual before/after proof and build identity. Markdown/docs are excluded from the functional-source manifest so closing evidence documentation can change separately.

The retained pre-correction source-v1 phase also passed 13/13 at **2026-12-17 17:54:17.884 UTC**. Its seal is `dist/ts-chat-003/final-build-v1.json`: 578 files, SHA-256 `1bf9ce70058f92cb54f545c241e5040c685fb81368a9ac850acf84f4f8594601`, Next build `KfBTTiY_DJMNYmnQynhqX`, sealed 17:54:28.865 UTC. It is not the selected final build. Both builds compile the isolated `http://127.0.0.1:3101` realtime origin; normal services are untouched. No dependency/lockfile change or deployment is introduced.

**Exact task cleanup PASS:** `node --import tsx dist/ts-chat-003/final-teardown.ts`, command label `final-teardown-v1`, exit0; result elapsed **6882.2209ms**, command **7424.6443ms**, **19:10:42.761–19:10:49.644 UTC**. `final-teardown-v1.result.json` verifies the exact TS-CHAT-003 container and anonymous volume absent; ports3100/3101/3102/64874 free; zero fixture/other clients across all five owned databases before stop; unused development DB has zero application tables; OOM0; all audit pools closed; five original container states/resources and cached image preserved. There was one exact stop, zero manual volume/image deletions or process kills, and **zero database operations after stop**. No service, test, browser or database work follows cleanup; closing checks are file-only.

<!-- TS-CHAT-003-ACTUAL-LEDGER-32:START -->
Completed selected command evidence, read from closed `.command.json` metadata and actual final log summaries. All rows below passed. Scoped/development reruns are not additional unique global tests.

| Exact command | Actual outcome | Native duration (ms) | Command duration (ms) | Evidence label |
| --- | --- | --- | --- | --- |
| `npm run lint` | PASS; exit 0 | — | 22163.2072 | `final-lint-v3` |
| `node node_modules/typescript/lib/tsc.js --noEmit --incremental false` | PASS; exit 0 | — | 10038.8046 | `final-global-types-v3` |
| `npm run messaging:typecheck` | PASS; exit 0 | — | 10212.4768 | `final-messaging-types-v3` |
| `npm run realtime:typecheck` | PASS; exit 0 | — | 6626.0029 | `final-realtime-types-v3` |
| `npm run realtime:client:typecheck` | PASS; exit 0 | — | 7302.6733 | `final-client-types-v3` |
| `npm run chat:typecheck` | PASS; exit 0 | — | 6818.4423 | `final-chat-types-v3` |
| `npm run perf:typecheck` | PASS; exit 0 | — | 4736.0638 | `final-perf-types-v3` |
| `npm run build` | PASS; exit 0 | — | 10362.8080 | `final-web-build-v3` |
| `npm run realtime:build` | PASS; exit 0 | — | 2448.9722 | `final-realtime-build-v3` |

Each completed label has `dist/ts-chat-003/<label>.command.json` and `<label>.log`. Only actual completed rows are counted; no historical result is inherited.
<!-- TS-CHAT-003-ACTUAL-LEDGER-32:END -->

## 33. Performance evidence

All five selected performance commands completed **PASS**, serially from **2026-12-17 18:02:00.821–18:03:49.041 UTC**, in `final-performance-checks-v2.phase.json`: three corrected tutor tiers, foundation query plans and foundation contention. The read-only `dist/ts-chat-003/performance-analysis-v1.json` and companion `performance-findings-v1.txt` record actual plans, full latency metrics, counts, hashes and limitations. The analysis artifact SHA-256 is `91b3c6fb14339a59b4a9e4393eff9e33cac78d3028e951a4d90ca956076886ef`. Workloads are bounded to 100/1,000/10,000 rooms and up to 100,000 memberships, with zero/single/tens/hundreds owner cases and identical 25-owned-room controls as unrelated data grows. These are local synthetic SQL results, not production capacity certification. The first serial performance controller stopped at the third command; its retained source-v1 evidence is:

| Evidence | Actual requested/seeded dimensions | Command outcome | Actual duration | Disposition |
| --- | --- | --- | --- | --- |
| `tutor-query-100-v1` | 100 rooms / 1,000 memberships; zero messages | PASS / exit 0 | Report 5633.9704ms; command 6064.2546ms | Retained baseline, superseded by measured query correction |
| `tutor-query-1000-v1` | 1,000 rooms / 10,000 memberships; zero messages | PASS / exit 0 | Report 9361.1097ms; command 9712.7047ms | Retained baseline, superseded by measured query correction |
| `tutor-query-10000-v1` | Requested 10,000 rooms / 100,000 memberships; seed did not complete | FAIL / exit 1, PostgreSQL `57014` during seed | Report 10348.4606ms; command 10706.0102ms | No 10k query result; owned schema/pool cleaned |

The retained fixed-25-owner statistics plan scanned **1,000 unrelated-inclusive membership rows at 100 rooms**, then **10,000 rows at 1,000 rooms**. Result correctness passed, but this growth violated the bounded-owned-query requirement and was a P2 finding. The corrected statistics SQL correlates indexed counts to each owned nonsuspended room; suspended rooms contribute no membership query. Corrected source-v2 passed all thirteen source checks, 208 chat PostgreSQL records and all three replacement measured tiers. The completed analysis below distinguishes literal EXPLAIN execution time from end-to-end repository latency and verifies bounded indexed counts.

The corrected source-v2 reports all passed with exact requested/seeded dimensions and source verification:

| Selected report | Actual rooms | Actual memberships | Report elapsed (ms) | Command elapsed (ms) |
| --- | --- | --- | --- | --- |
| `tutor-query-100-v2.json` | 100 | 1,000 | 5454.6493 | 5880.6628 |
| `tutor-query-1000-v2.json` | 1,000 | 10,000 | 10259.2598 | 10622.4638 |
| `tutor-query-10000-v2.json` | 10,000 | 100,000 | 49717.9754 | 50077.3624 |

All three reports record zero messages, zero push/email jobs, enabled normal constraints/triggers, bounded 100-row seed batches and owned schema/pool cleanup. Fifteen actual configuration updates per tier add fifteen corresponding audit events; analyzed plan writes roll back. No message/audit SELECT relation occurs in captured tutor room-query plans. Five keyset sorts each paginate the owned rows five times without duplication/omission. These assertions distinguish management-read privacy from the foundation regressions, which deliberately seed group history.

The fixed 25-room owner has **223 memberships, including four suspended rooms; 183 memberships excluding those rooms**, identical in every tier. The 100-room owner exists only at the two larger tiers, with **874 memberships, including fourteen suspended rooms; 734 excluding them**. The 100-total-room dataset correctly uses a 50-room comparison owner instead of an invented 100-room control.

| Total rooms / owner control | Overview p50 (ms) | Overview p95/max (ms) | Statistics EXPLAIN execution (ms) | Active-membership index loops |
| --- | --- | --- | --- | --- |
| 100 / fixed 25 | 21.9793 | 30.1405 | 0.242 | 21 |
| 1,000 / fixed 25 | 25.4969 | 31.0572 | 0.299 | 21 |
| 10,000 / fixed 25 | 19.7544 | 20.6776 | 0.248 | 21 |
| 1,000 / fixed 100 | 21.0819 | 21.3292 | 0.534 | 86 |
| 10,000 / fixed 100 | 21.1027 | 24.0817 | 0.803 | 86 |

Overview timings are end-to-end repository invocations including current authorization/transaction work; EXPLAIN values describe the statistics query alone. Corrected membership counts use the existing active-membership index with **no member-table sequential scan**, bounded to the owned nonsuspended rooms. The owner index is used at 1,000/10,000 rooms; the planner's small 100-row room-table scan is retained. No new index is added. SQL invocation counts remain **22 overview, 11 statistics/list/filter/search/first-page/keyset, 14 detail/membership and 17 update**, independent of displayed room count: no application per-card query growth. PostgreSQL repeated-node `actualRows` is a rounded per-loop average, so it must not be multiplied to invent exact membership totals. The logical totals above come from verified cohort counts. These measured replacement plans resolve the unrelated-membership-scan P2.

Most tutor operations have only five warm sequential samples; initial overview/suspended summary have one, and keyset samples depend on page count. Preserve the measured fixed-25/1,000 list outlier: **13.9810ms p50 / 61.0645ms p95=max**. Warm success is not a tail-latency SLA. The root resource ledger records PostgreSQL **2 CPU / 512 MiB**; tutor pools are at most **four application plus one control connection**, statement timeout 10s, connection timeout 2s and controller ceiling 600s/512 MiB. Observed maximum tutor-controller RSS is **141,524,992 bytes**, sampled at bounded operation/batch boundaries rather than continuously. The analysis did not independently probe live container limits.

Foundation `query-plans-v1.json` passed **77 plans** at actual **1,000 accounts / 20 rooms / 2,000 memberships / 5,000 group messages**, report **14390.0345ms**, command **15056.1954ms**. It records individual statement totals/maxima, not invented whole-operation p50/p95. `contention-v1.json` passed cohorts **10/50/100/250/500 members with eight workers**, zero failed jobs/deadlocks/timeouts, report **25506.9500ms**, command **26252.0780ms**. The 250-member `persistMessage` tail is retained: **1314.104ms max/p99 versus 75.132ms p95**. Both report monitor/fixture cleanup. Contention source hashes and all tutor before/after proofs match the selected raw source manifest; foundation query has no separate before/after wrapper and ran serially in the same root-controlled frozen-source phase.

The first 10k seed used batches of 1,000 with normal triggers/constraints and reached the unchanged ten-second statement timeout. The benchmark now uses at most **100 rows per seed batch** and sanitized phase progress, retaining the same requested dimensions, enabled triggers, pool/time/resource ceilings and cleanup. Its 29 pure guard cases passed in `tutor-benchmark-guards-batches-v2`, and the actual large-tier rerun completed successfully as recorded above. The first controller did not execute foundation/contention; the replacement controller completed both. Final analysis must include all fixed-owner cohorts, actual plans/rows/index use, bounded membership aggregates and no body/audit overfetch. Synthetic local SQL results do not establish HTTP, realtime, video or production capacity.

<!-- TS-CHAT-003-ACTUAL-LEDGER-33:START -->
Completed selected command evidence, read from closed `.command.json` metadata and actual final log summaries. All rows below passed. Scoped/development reruns are not additional unique global tests.

| Exact command | Actual outcome | Native duration (ms) | Command duration (ms) | Evidence label |
| --- | --- | --- | --- | --- |
| `node --import tsx benchmarks/chat-room-tutor-management.ts --rooms 100 --memberships 1000 --output dist/ts-chat-003/tutor-query-100-v2.json` | PASS; exit 0 | — | 5880.6628 | `tutor-query-100-v2` |
| `node --import tsx benchmarks/chat-room-tutor-management.ts --rooms 1000 --memberships 10000 --high-load --max-rooms 1000 --max-memberships 10000 --output dist/ts-chat-003/tutor-query-1000-v2.json` | PASS; exit 0 | — | 10622.4638 | `tutor-query-1000-v2` |
| `node --import tsx benchmarks/chat-room-tutor-management.ts --rooms 10000 --memberships 100000 --high-load --max-rooms 10000 --max-memberships 100000 --output dist/ts-chat-003/tutor-query-10000-v2.json` | PASS; exit 0 | — | 50077.3624 | `tutor-query-10000-v2` |
| `npm run chat:benchmark -- --output dist/ts-chat-003/query-plans-v1.json` | PASS; exit 0 | — | 15056.1954 | `foundation-query-v1` |
| `npm run chat:benchmark:contention -- --output dist/ts-chat-003/contention-v1.json` | PASS; exit 0 | — | 26252.0780 | `foundation-contention-v1` |

Each completed label has `dist/ts-chat-003/<label>.command.json` and `<label>.log`. Only actual completed rows are counted; no historical result is inherited.
<!-- TS-CHAT-003-ACTUAL-LEDGER-33:END -->

## 34. Security review findings

`final-senior-review-v1.json` retains the17:45 source-review snapshot and its actual later follow-ups. Its **`finalExecutionAndCleanupRead` at19:12:26.815 UTC** reviews closed source/build, all private metadata/logs and exact teardown facts. It covers current eligibility/ownership, account switching/suspension, immutable fields, durable request/rate isolation, capacity/CAS, expiry/audit rollback, safe projections, query bounds/grants and shared regressions. No open newP0/P1/P2 remains; three P2 corrections have regression/measured evidence and the spacing P3 has actual visual confirmation. This is collaborating agent review, not independent human approval or deployment authorization. The final document/link and consolidated file-only checks run after this handover freeze; their successful execution is not preclaimed here.

| Severity | Finding | Correction/evidence | Current disposition |
| --- | --- | --- | --- |
| P2 | Owned keyset anchor could move after an administrator edit/suspension and skip later results | Opaque sorting-position revision checked against the owned anchor in the same query snapshot; obsolete positions reject for deliberate reset; suspended timestamp keys stay constant | Fixed; corrected source-v2 208 PostgreSQL records include ties/update/suspend/rename/hidden-anchor regressions |
| P2 | Valid maximum search with JSON-escaped characters exceeded the original fingerprint bound | Bound accommodates normalized escaped search, with focused cursor regression | Fixed; regression passed within corrected source-v2 360 chat/1,584 global units |
| P2 | Statistics planner scanned unrelated memberships as the dataset grew | Changed to per-owned-room correlated counts; verified fixed-25 21 index loops at every tier and fixed-100 86 loops at larger tiers, no membership Seq Scan | Fixed; source-v2 unit/PG and all-tier measured plans/latency analysis passed, with actual tails/limits retained |
| P3 | Suspended backlink and status badge visually ran together | Actual development review led to explicit flex spacing; all39 first-run final images actually reviewed | Fixed and visually confirmed in final-v1 image14; actual source-v2/build provenance retained |
| P3, inherited | Administrator SSR parser normalizes an empty duplicate URL value before recording the key | Tutor parser/shared strict HTTP helper reject duplicates; current auth, parameterized SQL and page bounds remain enforced | Recorded baseline normalization inconsistency; no authority/ownership bypass; retained for later cleanup |

The original document scope/generation/suspend latch, separate HMAC namespaces, strict bounded transport, immutable ownership, safe suspended projection and fresh server authority remain explicit. All required runtime executions passed, with failed diagnostic attempts retained and excluded from final pass totals. The inherited P3 normalization issue is documented below; no unresolved critical/high or practical P2 issue is hidden.

**Closing artifact locations and sequence:** after this documentation freeze, root runs `node dist/ts-chat-003/review-files.cjs` and `node dist/ts-chat-003/review-links.cjs`, recording `final-file-review-v1.log`/`.command.json` and `final-link-review-v1.log`/`.command.json`. `node dist/ts-chat-003/finalize-evidence-selection.cjs` selects only actual closed results into `final-evidence-selection-v1.json`; `node dist/ts-chat-003/final-evidence.cjs --final` checks those records, retained runtime hashes, source/build, images, all48 criteria and teardown, producing `final-evidence-v1.result.json` on success. These final file-only steps follow the handover write; this document does not preclaim their execution or PASS. The independent human review remains a separate next step.

## 35. Outstanding limitations

No required runtime execution remains outstanding. Limits remain explicit: five warm samples and retained list/send tails do not establish a production latency/capacity SLA; local SQL workloads do not certify HTTP/realtime/video performance. Actual image coverage is39 earlier plus four current-build views, with detail-width/off-screen limits in section24. Native browser chrome zoom, real screen-reader behavior, numeric contrast and full WCAG conformance are unverified. The inherited P3 duplicate-empty administrator parser normalization remains without authority/SQL impact. Previously authorized rendering can remain until bounded room-kind recheck or mutation handling; every protected request independently checks current authority. Discovery, invitations/approval, full member management, group transport/notifications, video and paid quotas remain future work. Independent senior review is recommended before004, with no deployment approval implied.

## 36. Manual testing instructions

The following are operator instructions, not additional executed verification commands. Apply all migrations through020 on the intended connection with `npm run db:migrate`, preserving existing data and prior migrations. For fictional manual testing, first create your own separate loopback database named **`tutorseekers_chat_development`** with PostGIS; never repoint/reset a normal database or reuse production/Railway data. Then privately configure:

```powershell
$env:DATABASE_URL = '<private loopback URL for tutorseekers_chat_development>'
npm run db:migrate
$env:CHAT_SEED_DATABASE_URL = $env:DATABASE_URL
$env:CHAT_SEED_PASSWORD = '<private password of 12–128 characters>'
npm run chat:seed:local
npm run dev
```

The guarded seeder refuses foreign/nonloopback databases, adoption of existing accounts, changed configured profiles and production/Railway environments. It preserves earlier fictional IDs and creates the11-persona/16-room manifest idempotently. No real person is verified, enabled, promoted or enrolled. Use the privately supplied fixture password for these required personas; no default password is documented:

| Persona | Fictional email |
| --- | --- |
| Verified Tutor A | `ts-chat-001.tutor@example.test` |
| Verified Tutor B | `ts-chat-001.tutor-b@example.test` |
| Unverified tutor | `ts-chat-001.unverified-tutor@example.test` |
| Administrator | `ts-chat-001.admin@example.test` |
| Student | `ts-chat-001.student@example.test` |
| Parent/guardian | `ts-chat-001.guardian@example.test` |
| Verified tutor with no rooms | `ts-chat-001.empty-tutor@example.test` |

Sign in through `/account`. As A, open **Dashboard → My Teaching Rooms → Create room**, enter a name/settings, leave private visibility for the safe default and choose **Save as draft**. Review the persisted room/owner slot, then deliberately **Publish room**, or use confirmed **Create and publish** for a new room. Check UTC conversion, default30/max100 capacity including yourself and posting/audience choices. Use B in a separate session to verify A's room is concealed. The unverified tutor sees an explanation without creation; student/guardian see no tutor controls. The administrator uses **Administration → Manage chat rooms**, with separate authority, to test concurrent edits and suspension. Verify the stale edit conflicts, suspension cannot be overridden, and sign-out/account switch removes old-form authority. Lock/archive/restore retain messages and independent restrictions. Detailed field rules, isolated three-run browser commands and troubleshooting are in [tutor management](tutor-room-management.md).

## 37. Acceptance criteria evidence matrix

**48/48 PASS.** The matrix maps every criterion to the actual current executions, reviewed implementation, images and exact cleanup. File/link and consolidated file-only artifacts are recorded after this document freeze as described in section34; no unexecuted result is invented.

| Criterion | Required behavior | Recorded evidence / closing gate | Status |
| --- | --- | --- | --- |
| AC-001 | Eligible verified adults access My Teaching Rooms | Three-run browser A; current eligibility units/PG (§§10,29) | PASS |
| AC-002 | Unverified tutors denied creation | Three-run B; direct403/no insertion; API/PG eligibility (§10) | PASS |
| AC-003 | Under-18 tutors denied | Current API/domain units and real PG eligibility matrix (§§10,26–27) | PASS |
| AC-004 | Unknown-age tutors denied | Current API/domain units and real PG eligibility matrix (§§10,26–27) | PASS |
| AC-005 | Students/guardians denied management | Three-run C; direct403 and no tutor controls (§§10–11) | PASS |
| AC-006 | Tutor role alone insufficient | Current canonical eligibility matrix and B/N/PG (§10) | PASS |
| AC-007 | Only current owner's rooms listed | Three-run A/R; membership elsewhere excluded; PG/117 plans per tier (§§11,33) | PASS |
| AC-008 | Foreign private metadata concealed | Three-run L plus API/PG404 projection checks (§11) | PASS |
| AC-009 | Platform rooms denied | Three-run C/L direct paths/mutations plus ownership PG (§11) | PASS |
| AC-010 | Other tutors' rooms denied | Three-run L; current protected-owner PG assertions (§11) | PASS |
| AC-011 | Draft saving | Three-run E persistence/refresh and owner row (§13) | PASS |
| AC-012 | Explicit create/publish | Three-run F/G confirmation, private/public canonical discovery (§13) | PASS |
| AC-013 | Private default | Three-run E/F checked radio and stored private publication (§13) | PASS |
| AC-014 | Three visibility modes | Canonical enum/API/domain/PG plus implemented radio controls (§14) | PASS |
| AC-015 | Supervised audience unavailable | Current API/domain/PG create/update/activation denials (§§14,17) | PASS |
| AC-016 | All tutor posting modes | API owner-only positive case, canonical unit/PG modes, shared controls (§14) | PASS |
| AC-017 | Tutor capacity enforced | Three-run I >100 rejection plus canonical limits/admission races (§§14,22) | PASS |
| AC-018 | Server-resolved owner | Three-run E stored owner/creator plus forged-field HTTP/PG denials (§§11,13) | PASS |
| AC-019 | Atomic compulsory owner | Three-run E/P singleton owner plus PG membership/audit rollback (§§13,21) | PASS |
| AC-020 | Owner occupies one slot | Three-run E active draft owner, exact aggregate/cohort counts (§§13,33) | PASS |
| AC-021 | Duplicate creates one room | Three-run P lost-successful-response replay plus parallel PG (§19) | PASS |
| AC-022 | Tutor/admin request isolation | PG same-identity role-change isolation file and separate020/019 tables (§19) | PASS |
| AC-023 | Permitted edits | Three-run H stored metadata/rules/capacity, canonical validators (§14) | PASS |
| AC-024 | Immutable ownership | Three-run H/L unchanged ownership/creator/time/sequence plus strict fields (§§11,14) | PASS |
| AC-025 | Capacity floor | Real PG reduction/admission serialization and typed no-audit failure (§22) | PASS |
| AC-026 | No stale overwrite | Three-run Q actual administrator-first409 plus independent PG races (§22) | PASS |
| AC-027 | Lock/unlock | Three-run J actual confirmed lock/unlock plus canonical PG (§15) | PASS |
| AC-028 | Archive/restore | Three-run K actual archive/restore and retained row snapshots (§15) | PASS |
| AC-029 | Suspension cannot be bypassed | Three-run M real admin suspension, tutor403 and five-key summary (§16) | PASS |
| AC-030 | Restore preserves restrictions | Three-run K retained admin ban/message/member rows plus PG floors (§§15,17) | PASS |
| AC-031 | Expired activation denied | Current canonical domain/PG expiry lifecycle and expired S view (§§15,27) | PASS |
| AC-032 | Verification loss denies management | Three-run N actual profile loss/direct403/no change plus queued PG (§§10,22) | PASS |
| AC-033 | Old-session form cannot create for new account | Three-run O genuine second-tab A→B, retained marker fence/old-scope401 (§12) | PASS |
| AC-034 | No administrator-only data | Three-run M/S SSR/HTTP/DOM privacy plus PG safe projections (§§16,21) | PASS |
| AC-035 | Transactional audits | PG rollback/no-op/replay checks; three-run P singleton audit (§21) | PASS |
| AC-036 | Accurate statistics/counts | Three-run A authoritative SQL; fixed25/100 actual cohort counts/index plans (§33) | PASS |
| AC-037 | Owner-bound search/pagination | Three-run R, exact-tie/obsolete-anchor PG and all5 sorts ×5 measured traversals (§§11,33) | PASS |
| AC-038 | Accessible preserved validation | Three-run I/Q field/error/unsaved assertions; shared UTC/form units (§§14,23) | PASS |
| AC-039 | Responsive layouts | Three-run S six widths/context reflow;39+4 actually reviewed images with limits (§§23–25) | PASS |
| AC-040 | Keyboard/dialog access | Three-run S focus/Tab/Shift-Tab/Escape/return and named/described dialogs (§23) | PASS |
| AC-041 | Administrator regressions pass | Current16/16 browser, API units and PG; five room-phase raw checks (§30) | PASS |
| AC-042 | Safeguarding/private messaging preserved | 544 retained PG records and all9 current private aliases/193 records (§31) | PASS |
| AC-043 | Three consecutive tutor suites | Three unchanged-source20/20 runs and closed PASS phase (§29) | PASS |
| AC-044 | Tests/types/builds pass | Source13PASS/1,584 global tests;544 PG;3×20Tutor;16Admin;193private;5performance (§§26–33) | PASS |
| AC-045 | Documentation complete | Current README/architecture/admin/tutor guides and38-section handover; closing artifacts in §34 | PASS |
| AC-046 | No unfinished general member feature | Implemented routes/nav/future boundaries and unchanged product-source proof (§§4,8,35) | PASS |
| AC-047 | No external infrastructure | Preserved lockfile/dependencies/migrations;020tables in existing PG (§§2,18,32) | PASS |
| AC-048 | Ready for independent senior review | Completed execution/review/cleanup evidence; independent human review before004 (§38) | PASS |

## 38. Recommendation on readiness for TS-CHAT-004

**Ready for independent senior developer review before TS-CHAT-004.** All required implementation/runtime executions and exact cleanup passed: thirteen source checks,1,584 unique global tests,544 PostgreSQL records, three consecutive20/20 tutor runs, administrator16/16, all nine private aliases/193 records and five measured performance workloads. The48 criteria are PASS with explicit evidence and honest visual/performance/P3 limits. Root records the final file/link/selection/consolidated artifacts after this document freeze; their unexecuted PASS is not claimed here. Independent human approval and deployment are not implied. Discovery, invitations, approvals, live group messaging, notifications and video remain their later tickets.
