# TS-CHAT-015A — Read-only room member management

This ticket adds a shared, accessible member management dashboard. It does not add removal, banning, reinstatement, posting mutes, role changes or ownership changes. TS-CHAT-015B, 015C and 015D will continue on the same feature branch and draft pull request.

## Source control and delivery

- Branch: `feature/ts-chat-015-member-management`.
- Actual base: `feature/ts-chat-014-message-moderation` at `ea276ca26b706cb28677c487c5f041351f0e6fca`.
- PR #9 was open and unmerged at preflight, so delivery requires one stacked draft targeting that branch, explicitly dependent on PR #9.
- Final commit, verified remote SHA, draft PR and GitHub Actions are recorded in the PR delivery notes and completion report.
- No merge, previous-feature-branch modification, force push or production deployment is authorised by this ticket.

## Routes and navigation

| Route | Entry and purpose |
| --- | --- |
| `/admin/chat-rooms/[roomId]/members` | **Manage members** from administrator room management |
| `/tutor/chat-rooms/[roomId]/members` | **Manage members** from eligible owned-room management |
| `/chat-rooms/[roomId]/members/manage` | **Manage members** from an authorised room conversation |

Thin route wrappers share `MemberManagementPageShell`, the existing `DirectorySessionBoundary`, and the reusable member workspace, filters, desktop table/mobile list and Radix detail dialog. Each route includes its own management/chat return link. Labels, badges, live status messages, focus indicators, keyboard controls and responsive layouts use existing theme tokens/components. Closing details restores focus to the still-authorised trigger and preserves applied filters.

The read-only HTTP operations are `GET /api/chat-rooms/[roomId]/members/manage` and `GET /api/chat-rooms/[roomId]/members/manage/[memberRef]`. Other methods return 405. Every operation verifies the current Better Auth actor, session-bound scope header, room authority and existing read allowance; inaccessible targets receive generic errors and responses are `private, no-store` with `Vary: Cookie`. Caller-supplied roles, identity IDs and ownership flags are rejected.

## Reused architecture and permissions

The repository uses `withChatRoomTransaction`, the sole `resolveRoomModerationAuthority` resolver, the canonical member/restriction tables, existing bilateral-block SQL, `loadRestrictions`, existing approved roster-name projection and the existing authenticated-encryption workflow token codec. It does not replace `listMembers`, the internal known-target management projection, or the existing membership change/clear operations.

| Actor | Membership metadata access |
| --- | --- |
| Platform administrator | Permitted room metadata through canonical administrative oversight; no automatic conversation-body or private-preference access |
| Eligible tutor owner | Their own currently eligible active rooms, subject to canonical owner, audience, session, membership and block rules |
| Current room moderator | Their currently authorised active rooms; no protected owner or current administrator target rows |
| Ordinary member, unrelated tutor, former/restricted moderator | No member management access |

Owners are derived from the immutable room owner relationship; `owner` is only a display/filter value, not another stored membership role. Platform account roles remain separate from room member/moderator roles. Canonical access withdrawal, account restrictions and expired/revoked sessions are checked again on every repository request.

Lists, details, search and summary counts apply the same bilateral-block and protected-target concealment. Counts describe only the authorised filtered dataset, not hidden members or online occupancy. Capacity is the room's configured maximum. Existing internal `getMembershipForManagement` deliberately permits a minimal, already-known target CAS projection in circumstances where author visibility is denied; that exception is not exposed as dashboard discovery or a blocking bypass.

The service uses the existing invitation/workflow **`workflow-read`** allowance, default **120/minute**, without consuming the separate join/leave transition budget or adding a rate-limit table.

## Search, pagination and member details

Search is submitted with **Apply filters**, not on every keystroke. Input is trimmed, NFC-normalised and bounded to 100 Unicode characters. Case-insensitive matching is parameterised literal substring matching; `%`, `_` and backslash have no wildcard meaning. The approved bounded display label, with contact-like account labels replaced by `Room member`, is selected before search, sorting or counting. Deleted accounts use `Former member`; email, telephone, account IDs and private profile fields are not selected for display.

Status filters use the actual `active`, `left`, `restricted`, `removed` and `banned` domain values. Role filters use derived owner, moderator and member presentation. Sorting supports name ascending, name descending, most recently joined and earliest joined, with a stable identity tie-breaker inside SQL. Pages default to 25 and cannot exceed 100; the browser receives one bounded page rather than the room's full membership list.

Encrypted opaque cursors are bound to actor/session, room, current authority context, exact search/filter/sort/page-size criteria and a current visible anchor revision. Changed criteria reset pagination. Malformed, cross-room, cross-session, concealed or stale anchors fail safely. The server still rechecks current permissions; possession of a cursor grants no access.

Member details show only approved name, room role, membership status, applicable joining/departure dates, effective restriction severity and permitted active restriction layers. A layer at or below the viewer's authority exposes its original authority label, status and imposition date. Higher layers expose only a safe existence indication, without their authority, dates, imposing identity, confidential notes or safeguarding evidence. No membership action buttons are included.

`joinedAt` represents the database-managed continuous admission, not account registration. The opaque member reference separately fences membership generation, continuous admission, restriction revision and member version. These counters are not exposed as browser metadata, and none substitutes for a private read cursor. Detail responses echo the validated requested reference so stale selection responses cannot replace another member.

## Browser authority and request bounds

The existing directory account/session boundary and its scope header fence account changes. The controller retains at most one page and one explicit detail; request epochs and aborts reject obsolete search/detail responses even if a transport ignores cancellation. No browser member cache, background member polling, extra WebSocket, new event infrastructure or browser storage is added.

Existing realtime security-reset signals trigger concealment and fresh authoritative loading. Enabled transport disconnection, hidden/blurred presentation, session uncertainty, confirmed denial and account changes clear protected displayed state. The optional realtime-disabled configuration still verifies HTTP requests and focus/session boundaries, but cannot guarantee immediate remote revocation notification while a tab remains continuously focused. This is a documented transport limitation; a retained page never authorises a later server operation.

## Storage and query measurement

No migration, table, stored membership role, restriction hierarchy or realtime contract is added. Existing schema and grants remain the deployment prerequisites. The list and filtered summary share one set-based statement; profiles/restrictions are not individually fetched per listed member. A detail uses one narrow authorised member selection and one bounded restriction query.

Focused local measurements and `EXPLAIN (ANALYZE, BUFFERS)` used isolated disposable PostgreSQL/PostGIS fixtures. Each cohort measured 20 first-page reads after five warm-ups, returning at most 25 members. All p95 values passed the unchanged 200ms target:

| Room members | First-page p95 | Statements/read, including transaction |
| ---: | ---: | ---: |
| 25 | 20.772ms | 14 |
| 100 | 28.016ms | 14 |
| 500 | 39.042ms | 14 |
| 1,000 | 45.903ms | 14 |

The maximum at 1,000 members was 62.498ms. The 14 statements include current account/session/room checks and transaction control; one statement returns the page and filtered counts, with no per-member profile/restriction requests. The representative plan recorded 0.568ms planning and 25.186ms execution. Hardware was Windows, Node v24.10.0, Intel Xeon W-2135 at 3.70GHz, 12 logical CPUs and 68,376,317,952 bytes host RAM. The owned PostgreSQL container's two CPUs/1GiB are configured limits, not measured usage.

The focused measurement passed 1/1, natural exit 0, in 24.489s test time/25.030s Node duration (`query-measurements-1`). Raw distributions and the actual plan remain ignored in `dist/ts-chat-015a/member-query-measurements.json`. Final read-only cleanup audit verified zero fixture schemas, other user schemas, other client backends, temporary roles and unexpected databases. Only the owned container and its anonymous volume were removed; all five pre-existing containers and four protected volumes were preserved, three owned ports rebound and private configuration removed. No sustained load or full platform benchmark was run.

## Validation ledger

| Validation | Recorded status |
| --- | --- |
| New policy/validation, API, client and React units | **43/43 PASS**: 14 data, 13 API, 11 client/controller and 5 React records; final React 5/5 followed the hook correction |
| New functional PostgreSQL tests | **13/13 PASS** (12 children plus parent), `final-functional-postgres-3` |
| Existing directly affected PostgreSQL records | **51 passed** within `focused-postgres-1`; **21 message records passed** within `focused-postgres-2`; those complete commands had new-test failures and are not reported as whole-command passes |
| Existing directly affected membership, permission and management units | **180/180 PASS**, `affected-unit-regressions-1` |
| `npm run lint` | **PASS**, clean, 40.531s, `final-lint-2`; focused browser fixture lint also passed |
| `npm run chat:typecheck` | **PASS**, including a final execution after all browser fixture changes |
| `npm run chat:check:locale` | **PASS** with the isolated database configuration |
| `npm run build` | **PASS**, 14.598s, `final-build-3`, after final navigation correction |
| `npm run chat:test:member-management` | **10/10 PASS**, nine functional scenarios plus parent, 34.753s Node / 35.261s wrapper, `member-management-browser-4`, after final relevant changes |
| Focused query measurement and plan | **1/1 PASS**, all four cohort targets and constant statement count, `query-measurements-1` |
| `git diff --check` and final status | Whitespace checked; intended source changes reviewed before commit. Clean post-commit status is verified in delivery notes. |

The first API execution passed 12/13 and demonstrated that permissive transport validation accepted a raw UUID detail reference. The handler now reuses strict member-reference validation, returning a generic 404 before repository access; the unchanged regression then passed in the complete 13/13 execution. The initial affected PostgreSQL run recorded 61/64: two new negative tests used asynchronous rejection assertions around synchronous input validation. Correcting those assertions led to the final complete functional 13/13 pass. Initial measurement seeding exceeded the fixture's existing 10-second timeout while normal profile triggers processed a large statement; batches of 50 preserve those triggers without changing the target or production timeout. The final focused measurement passed. Existing passing records from the two earlier PostgreSQL commands are retained as such, without relabelling failed commands as passes.

The initial locale wrapper inherited the development database for the locale command's read-only metadata query. The wrapper was corrected to supply the isolated `DATABASE_URL`; the final isolated locale command passed. Native attempt 1 checked focus before Radix's deferred unmount/focus-restoration event. Attempt 2 passed scenarios A–E before scenario F's exact URL interceptor missed the default query parameters. The fixture now observes the actual cleanup event before the unchanged exact focus assertion and matches the selected endpoint independently of its query. Native attempt 3 passed 10/10 in 34.492s before final navigation review; attempt 4 passed the complete 10/10 in 34.753s after the owner link was aligned with the unchanged canonical active-room gate. No permission was broadened. Earlier failures remain retained, rather than relabelled as successful executions.

The focused browser suite uses fictional administrator, tutor owner, moderator, member and unrelated tutor accounts to verify navigation, filters, pagination, details, denial, authority loss, mobile and keyboard behaviour. The final complete execution passed nine functional scenarios plus its parent, with zero browser errors or web error chunks, successful browser/web/realtime/schema shutdown and natural process termination. This includes real moderator demotion, actual account switching, held authorized responses and 375px mobile layout. Repetitions corrected observed failures or qualified the final relevant navigation change; no three-consecutive-pass requirement was imposed. Unrelated full local regression/benchmark suites were not run. Command totals include parent records and overlap; they are not an aggregate unique-scenario count. Generated logs, screenshots and plans remain ignored.

## Remaining work

TS-CHAT-015B adds deliberately authorised removal, banning and reinstatement controls on this same branch/PR. TS-CHAT-015C adds posting mutes; TS-CHAT-015D supplies integration and broader performance qualification. None is included in this read-only dashboard. Human screen-reader testing and production-capacity claims are not established by the focused automated checks.
