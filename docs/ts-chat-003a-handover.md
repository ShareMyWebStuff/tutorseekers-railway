# TS-CHAT-003A — Lifecycle, session recovery and audit corrections

Baseline: clean `main` at `3f55a41a70df3174ed3b5deb0c33eaca6d6e6003`. All seven required validation commands passed, including administrator 17/17 and tutor 21/21 browser records; exact disposable-resource cleanup also passed. All 25 acceptance criteria are PASS with the evidence below. Historical ticket results are not counted as current passes. No production/normal-development database changes, deployment or remote push are part of this correction.

## 1. Original defects

- **P1:** suspended → archived lifted suspension, restored archived-history access and allowed subsequent tutor reactivation.
- **P2:** temporary authority-check errors unmounted administrator/tutor forms and destroyed unsaved input.
- **P2:** `room_created` lacked the authoritative initial status, making draft creation indistinguishable from immediate publication.

## 2. Root causes

The TypeScript and PostgreSQL lifecycle matrices both allowed direct suspended archival. The shared boundary conflated unsuccessful checks with confirmed denial. Canonical creation wrote empty creation metadata, and administrative presentation had no initial-status description.

## 3. Corrections implemented

Suspension now permits only explicit administrator restoration to draft, active or locked. Active/locked still enforce owner eligibility, expiry and supported audience. Archive is absent from administrator transitions/UI, and direct repository/HTTP/SQL attempts fail without changing status, history access or audits. Ordinary authorised archival and independent membership restrictions remain unchanged.

The shared typed boundary retains mounted forms only in memory during `429`, server/network errors, malformed responses and a ten-second timeout, while hiding/inerting protected controls and blocking submission. Controlled retries use 5/15/30/60-second backoff and honour Retry-After. Only valid original-scope/current-authority recovery restores the same form; confirmed loss, changed scope, sign-out or changed room access clears protected state. Versions and creation UUIDs do not silently rebase. Obsolete requests/timers are cancelled and late responses fenced.

Self-review also corrected a P2 portal escape: publication dialogs now share the concealment/confirmation fence and cannot restore focus into hidden controls. Healthy background checks preserve dialog focus. Administrator forms pin their original values/version/request snapshot across same-room server props and are keyed by room ID, avoiding silent rebasing.

Canonical creation records validated `{status: "draft"}` or `{status: "active"}` in its existing single creation audit. Labels are **Room created as draft**, **Room created and published**, or legacy **Room created**. Later draft publication remains **Room published**. No historical inference/backfill or duplicate publication event is introduced.

## 4. Files changed

The current scoped inventory is 17 modified and 6 new files:

```text
docs/chat-room-administration.md
docs/chat-rooms.md
docs/tutor-room-management.md
src/app/admin/chat-rooms/[roomId]/edit/page.tsx
src/components/chat-admin/room-form.tsx
src/components/chat-rooms/confirm-dialog.tsx
src/components/chat-rooms/session-boundary.tsx
src/lib/chat-rooms/admin-presentation.ts
src/lib/chat-rooms/permissions.ts
src/lib/chat-rooms/repository.ts
tests/browser/chat-admin-browser-fixture.ts
tests/browser/chat-admin-browser.test.ts
tests/browser/chat-tutor-browser-fixture.ts
tests/browser/chat-tutor-browser.test.ts
tests/chat-permissions.test.ts
tests/integration/chat-admin-management.test.ts
tests/integration/chat-migration.test.ts
db/migrations/021_chat_room_lifecycle_and_audit_corrections.sql (new)
docs/ts-chat-003a-handover.md (new)
tests/browser/chat-management-recovery.ts (new)
tests/chat-lifecycle-audit-corrections.test.ts (new)
tests/chat-session-boundary-react.test.ts (new)
tests/integration/chat-lifecycle-audit-corrections.test.ts (new)
```

Migrations 001–020, historical handovers, dependencies and the lockfile are unchanged; no framework, schema tables/columns or privileges are added.

## 5. Migration details

Apply `021_chat_room_lifecycle_and_audit_corrections.sql` with `npm run db:migrate` on the intended local connection. It replaces the existing room/audit guards without tables, columns, grants or record rewrites. Direct suspended → archived updates fail with `23514`. Creation metadata retains legacy `{}` compatibility, accepts only draft/active initial status when supplied and rejects other creation keys/statuses; the general strict allowlist remains intact. Audit immutability and privileges are preserved.

The [read-only historic suspension diagnostic](chat-rooms.md#historic-suspension-diagnostic) identifies potentially affected currently archived rooms for administrator review. It does not establish intended access, may see incomplete history, and does not automatically repair statuses. No diagnostic against ordinary development or production data is claimed here.

## 6. Regression test evidence

Targeted policy/API/PostgreSQL tests cover rejected suspended archival, concealed history after rejection, no rejection audit, explicit safe recovery, ordinary archival, preserved bans/restrictions, clean/populated-020 installation and atomic migration failure. Audit cases cover tutor/admin draft/active creation, presentation, legacy compatibility, invalid metadata, idempotency and transactional rollback.

The final chat unit run includes 38 controlled React tests covering temporary errors/timeouts, hidden/inert/submission protection, same-session recovery, denial/account/room changes, Retry-After, overlap/stale responses, cleanup, actual form version/UUID snapshots and both actual publication portals. New browser recovery scenarios inject authority `429`/`503` only, recover against the real authenticated server, prove the same field/values and creation UUID survive, and require a conflict after an administrator saves during interruption. Existing administrator suspension and audit scenarios gain direct assertions. No prior assertion is removed to obtain a pass.

The focused backend regression first recorded 1 pass/6 failures, then all 7 passed after correction; an overlapping focused unit run passed 98. The initial PostgreSQL run had 216/217 pass because a test expected SQL `23514` from a repository operation that correctly returned `CONFLICT`; the predicate was corrected without changing production behavior, and the full rerun passed 217. Initial component-test typing and render-time clock lint issues were corrected, followed by the current passing checks. The portal finding gained regression coverage. Administrator browser attempts retained: 15/17 (native 41719.3171ms, command 42071.1833ms) from a nested helper's browser-incompatible TypeScript `__name` wrapper, fixed inline; 14/17 (47403.7096/47746.8162ms) when later sign-ins encountered actual authoritative `get-session` 429; then 15/17 (78483.2965/78868.4668ms), with F2/K/L passing but an unawaited navigation-response promise timing out during N. Chat-only readiness now honours observed retry headers before bounded blank-account-page retries; navigation uses a finally-cleaned response listener and the original 20-second bound. No global readiness, successful sign-in, limits, contexts, application code or assertions were bypassed. The corrected full administrator run passed 17/17, including F2 and A–O; the strict wrapper observed a real ten-second retry deadline and verified signed-out HTTP 200 before signing in once. Earlier failures are not substituted for the final results below.

## 7. Validation results

| Command | Actual result | Native / command ms |
| --- | --- | --- |
| `npm run chat:typecheck` | PASS after the final helper changes (`chat-types-last`) | — / 8005.3994 |
| `npm run chat:test` | 405 PASS (`chat-unit-v3`) | 7041.7520 / 7434.7351 |
| `npm run chat:test:db` | 217 PASS (`chat-db-v2`) | 70307.2214 / 70694.0480 |
| `npm run lint` | PASS: 0 errors, 1 inherited unmodified tutor-radio `aria-invalid` warning (`lint-v3`) | — / 22898.6937 |
| `npm run build` | PASS | — / 11798.2542 |
| `npm run chat:test:admin` | 17 PASS (`admin-browser-v4`), zero fail/skip/cancel/TODO | 71325.0839 / 71701.2836 |
| `npm run chat:test:tutor` | 21 PASS (`tutor-browser-v3`), zero fail/skip/cancel/TODO | 137710.0697 / 138052.2491 |

Current logs and exact argv are retained under ignored `dist/ts-chat-003a/`. Selected final test runs have zero failures, skips, cancellations or TODOs. Only disposable PostgreSQL fixtures and isolated loopback browser services were used. One successful relevant browser run per interface is sufficient. Unrelated performance/load, typing/presence and push/email suites were not run or claimed as passing.

The first tutor run passed 19/21 records (native 114098.4207ms, command 114436.1073ms): H2 passed, but old O expected immediate authority 200 after a genuine 429. O now respects the observed deadline through the application's own retry and then requires real 200, original scope, the same field and unchanged input; no test delay, reload, budget reset or later account-switch assertion changed. The second tutor run passed 19/21 (145318.2306/145691.1264ms): O passed, but N's saved locators raced the correct unmount after confirmed 403. Its atomic snapshot now more strongly requires the description field absent and no visible save action. The final unchanged-application run passed 21/21.

After test-harness-only changes, `node node_modules/eslint/bin/eslint.js tests/browser/chat-admin-browser.test.ts` passed (4616.9739ms); the same command with `tests/browser/chat-management-recovery.ts tests/browser/chat-admin-browser-fixture.ts tests/browser/chat-tutor-browser-fixture.ts` passed (4534.2001ms), and with `tests/browser/chat-tutor-browser.test.ts` passed (4653.4153ms). The current production build/application source did not change during those helper corrections.

Exact cleanup passed at `2026-12-17T20:09:48.951Z` (`cleanup.json`; command 2735.7488ms): owned container/anonymous volume absent, zero other clients/fixture schemas, ports 3100/3101/3102/64875 free, five original containers and cached image preserved, and zero database operations after stop. Final static diff/link/preservation checks follow this document freeze; no unexecuted PASS for those closing checks is claimed here.

| Criterion | Evidence | Status |
| --- | --- | --- |
| AC-001 | Canonical/SQL suspended transition regression | PASS |
| AC-002 | Rejected archival preserves suspension/history | PASS |
| AC-003 | Administrator projection/UI has no Archive action | PASS |
| AC-004 | Direct repository/SQL rejection | PASS |
| AC-005 | Historical reads remain denied after rejection | PASS |
| AC-006 | Suspended tutor edit/restore denial | PASS |
| AC-007 | Ordinary archive and explicit restore regressions | PASS |
| AC-008 | Controlled temporary-failure form tests | PASS |
| AC-009 | Hidden/inert/ARIA boundary assertions | PASS |
| AC-010 | Submission capture and browser mutation assertions | PASS |
| AC-011 | Same-DOM/value real-server recovery | PASS |
| AC-012 | Confirmed-denial component tests | PASS |
| AC-013 | Scope/account-switch clearing tests | PASS |
| AC-014 | Timeout/backoff/Retry-After tests | PASS |
| AC-015 | Aborted/stale response generation tests | PASS |
| AC-016 | Tutor/admin draft creation audit | PASS |
| AC-017 | Tutor/admin active creation audit | PASS |
| AC-018 | Administrative draft/published/legacy descriptions | PASS |
| AC-019 | Populated upgrade and legacy audit compatibility | PASS |
| AC-020 | Idempotent creation audit count | PASS |
| AC-021 | Clean/populated/rollback migration tests | PASS |
| AC-022 | Current chat policy/PostgreSQL regressions | PASS |
| AC-023 | Actual type/unit/database/browser/build results | PASS |
| AC-024 | Complete scoped diff review | PASS |
| AC-025 | Final evidence and independent-review recommendation | PASS |

## 8. Remaining limitations

Historic suspension-to-archive cases require deliberate administrator review; this correction cannot infer past intent or claim that ordinary/production data has been scanned. Retained forms are not persisted and are lost on deliberate navigation/reload or confirmed authority loss. Browser fault responses are controlled operational failures followed by real successful authority checks; they do not certify external availability or full WCAG compliance. Source self-review has no unresolved P0–P2 finding. The inherited lint warning is outside changed lines.

## 9. Readiness for TS-CHAT-004

**Ready for independent senior review before TS-CHAT-004.** The seven required commands, 405 chat unit records (including 38 controlled React cases), 217 PostgreSQL records, administrator 17/17 and tutor 21/21 browser runs and exact cleanup passed. All 25 criteria map to that evidence. Root records the closing static checks after this freeze; independent human approval and deployment are not implied. No room directory, invitations, membership workflow, group transport/notifications or other new management feature is introduced.
