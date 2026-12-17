# TS-CHAT-004 — Chat room directory and navigation

Implemented and verified on 17 December 2026. All six required commands pass, including 419 chat unit, 245 PostgreSQL and 13 directory browser records. Earlier ticket results are not counted as current passes.

## Implementation

Authenticated navigation gains **Chat Rooms** between Messages and Lessons, with the existing Messages unread indicator and a compact accessible mobile menu. `/chat-rooms` provides My Rooms, Community Rooms and Tutor Rooms. `/chat-rooms/[roomId]` provides room information with a return link to the selected section/page. Eligible tutors and current administrators receive separate management shortcuts.

The member repository returns explicit safe DTOs, applies eligibility/ownership/membership/blocking filters before 12-room keyset pagination, and counts active memberships with bounded indexed aggregates. Cursors conceal their anchor and bind to the current session/account/section. Details independently recheck discovery or active membership reading permission; management authority does not grant member access.

## Permission decisions

Unknown-age, under-18, unverified-tutor, restricted and administrator-only accounts do not gain group participation. Draft, suspended, expired, archived, unsupported supervised and ineligible-owner rooms are excluded. Private rooms require current authorised membership. Removed/restricted/banned membership prevents discovery; former private membership does not grant access. Owner/member bilateral blocks apply without suppressing unrelated members' discovery. Full rooms retain existing members; locked rooms are presented as read-only.

Archived historical reading rights remain unchanged in the canonical domain, for an explicitly authorised history interface in a later ticket. Viewing directory/details does not join rooms, change read cursors or send notifications. The page boundary conceals previous protected content on authentication invalidation and page restoration, with fresh server navigation on return from the background and no polling.

Missing, malformed and inaccessible details return the same server-rendered unavailable state, HTTP 200 and no-index metadata. Expected access denial renders directly in the streamed page; operational database failure retains a separate safe retry state and expired authentication follows sign-in. This avoids an interrupted Suspense boundary without creating a resource-existence oracle.

## Database and preserved work

No TS-CHAT-004 database migration or additional service is needed. Existing indexes and the normal authentication pool are reused. TS-CHAT-003A was already staged on `main` at `3f55a41`; its 23 staged paths, including migration 021 and prior handover, are preserved. New work is left local; there is no push or deployment.

## Files changed

The ticket adds 21 files and modifies 8 existing files:

- `src/app/chat-rooms/`: directory/detail pages, loading, error and unavailable states.
- `src/components/chat-directory/`: room cards/details/sections and session concealment boundary.
- `src/lib/chat-rooms/directory-*.ts`: seven modules for safe types, validation, policy, projection, cursors, repository and server integration.
- `src/components/navbar-auth-button.tsx`, `src/components/site-chrome.tsx`: authenticated navigation, selected styling and responsive menu.
- `src/lib/chat-rooms/permissions.ts`, `shared/auth-return.ts`: canonical participant gate and explicit local sign-in return destination.
- Three `tests/chat-directory*.test.ts` files, `tests/integration/chat-directory.test.ts` and two `tests/browser/chat-directory-*.ts` files; existing `tests/auth.test.ts` extends its OAuth return regression.
- `package.json`, `tsconfig.chat.json`, `docs/chat-rooms.md` and this handover.

## Validation

| Check | Actual result |
| --- | --- |
| `npm run chat:typecheck` | PASS after final route and browser-test corrections (`types-concealment`) |
| `npm run chat:test` | 419/419 PASS |
| `npm run chat:test:db` | 245/245 PASS |
| `npm run chat:test:directory` | 13/13 PASS: 12 scenarios and parent, zero browser JavaScript errors (`directory-browser-v2`) |
| `npm run lint` | PASS: zero errors, one inherited warning in unchanged tutor form |
| `npm run build` | PASS after final unavailable-state correction (`build-concealment`) |
| Authentication regression | 29/29 PASS; fixed directory return token tests plus existing return tests 8/8 PASS |

The focused new database run passes 28/28 records, including 25 child scenarios. It compares SQL results with canonical policy for 12 current actor states, room ownership/audience/visibility combinations, restrictions, blocks, deleted/revoked owners and lifecycle states. Each 27-room keyset dataset returns 12/12/3 with no duplicates. Viewing records preserves memberships, messages, restrictions and private history/read boundaries.

Representative `EXPLAIN (ANALYZE, BUFFERS)` plans select 5/6/7 rooms and execute the membership aggregate 5/6/7 times for My/Community/Tutor sections respectively (0.295/0.264/0.367ms in the full database run). They use existing indexed identity/room joins; the bounded fixture does not justify a new index or establish large-scale performance. Actual JSON plans and command logs are retained under ignored `dist/ts-chat-004/`.

The first focused database run recorded 9/28 passing records. New test helpers held pool clients while requesting nested clients, invalid-UUID checks used a Promise assertion for a synchronous validator, and a page assertion compared randomly encrypted cursor bytes. Helpers now reuse their acquired client; UUID assertions wrap the call; repeated pages compare exact items and actual continuation semantics. No pool/timeout increase or production policy weakening was used. The corrected focused run passes all 28 records.

The first full browser run recorded 11/13 passing records: mobile scenario I and its parent failed. The menu test queried its modal-hidden trigger by accessible role while open; it now retains the actual trigger, verifies expanded/closed state and waits for Radix's asynchronous focus restoration within the existing bound. Strict browser diagnostics also found React #419 on expected unavailable pages. Focused real-account reproductions isolated the streamed `notFound()` interruption; direct unavailable rendering fixes it. A diagnostic run also caught the asynchronous focus-restoration assertion before it reached the denied-page checks; the actual suite now waits for the required focus state within its original bound. The rebuilt denied/missing/ineligible reproduction and final full browser run pass with zero JavaScript errors. No error filter, rate-budget change, increased timeout or weakened concealment assertion was used.

Final route/browser-file ESLint checks pass after the full lint run. Navigation regressions cover the real unread badge, Dashboard/Messages/Lessons destinations and mobile menu; the separate authentication suite exercises actual Better Auth OAuth state with simulated provider responses. Unrelated private messaging/push/email browser suites, realtime benchmarks and large-scale load tests were not run. Existing administrator/tutor management components and tests remain unchanged from the staged corrections.

## Representative screenshots

Six local PNGs are retained under `dist/ts-chat-004/screenshots/`:

- [Desktop community directory](../dist/ts-chat-004/screenshots/01-community-directory-1440.png)
- [Mobile community directory](../dist/ts-chat-004/screenshots/02-community-directory-375.png)
- [My Rooms](../dist/ts-chat-004/screenshots/03-my-rooms-1440.png)
- [Tutor Rooms](../dist/ts-chat-004/screenshots/04-tutor-rooms-1440.png)
- [Room details](../dist/ts-chat-004/screenshots/05-room-details-1440.png)
- [Empty My Rooms](../dist/ts-chat-004/screenshots/06-empty-my-rooms-1440.png)

All six representative screenshots were visually inspected. The browser run additionally verifies 320/375/768/1440px widths, no horizontal overflow, long copy, menu keyboard operation and focus restoration. Initial failed-run diagnostics are retained separately; these local ignored artefacts are not committed production data.

The disposable container and anonymous volume have been removed after confirming zero other clients/fixture schemas and free test ports. All five original containers and the cached image are preserved. No normal developer/production database was reset or edited, and no real notifications were sent. Exact cleanup evidence is `dist/ts-chat-004/cleanup.json`; final Git/index/link checks are recorded alongside it.

## Manual verification

1. Apply pending migrations on the intended local database, start the existing application and sign in with an eligible adult test account.
2. Open **Chat Rooms**. Switch sections, open a room, return to its section/page and use browser Back/Forward.
3. Compare an eligible student with a verified tutor: Tutors' Lounge and tutor management must follow the appropriate roles. An administrator-only account receives management navigation without member room content.
4. Verify a joined private room appears only for its authorised member. Suspend a listed room through administrator management, then open its old URL; its information must be concealed.
5. Check the compact menu and room cards at 320/375/768/1440px using keyboard navigation. Confirm viewing information does not enrol anyone.

## Limitations and readiness

This ticket provides directory and room information only. Joining/leaving, approval workflows, invitations, search, member lists, message history/composers, presence and group notifications remain deferred. Automated checks and representative visual inspection do not establish complete WCAG conformance.

Ready for TS-CHAT-005. The directory, current permission boundaries, bounded pagination and navigation foundation meet this ticket's 25 acceptance criteria. Focused root and independent agent reviews found and corrected the session-switch timing, operational-error classification, listing authentication race and streamed unavailable-state issues described above. Full accessibility certification, human approval and deployment are not implied.

Suggested commit: `feat(chat): add member chat room directory and navigation`. Suggested PR title: **TS-CHAT-004 — Chat Room Directory and Navigation**.
