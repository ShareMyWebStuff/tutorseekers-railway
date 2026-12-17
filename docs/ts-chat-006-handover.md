# TS-CHAT-006 — Joining, leaving and rejoining rooms

Completed 17 December 2026 against clean `main` at reviewed commit `22142be156dedbe573425f8e4c156cb8082dd07d`. All results below are actual current-ticket runs. Nothing is pushed or deployed.

## Implementation and permissions

The existing directory/details gain authenticated public Join actions and confirmed self-only Leave actions. Canonical join/leave functions are reused inside the authoritative transaction. Cards refresh membership counts and filtered results without navigating away; departure clears protected content/portals before safe directory navigation. Search, filters and sorting survive, with invalidated cursors restarting the same filtered first page.

Action tokens use authenticated encryption bound to the original account, session, room, action and membership status/generation/version or initial absence. Exact one-step completion recognises duplicate/lost-response retries without another audit. An old leave cannot remove a later generation. Ordinary members join as members; a former moderator rejoins without restored privileges. Canonical capacity locking, current safeguarding, owner eligibility, blocks, restriction authority and transactional audits remain authoritative.

The minimal `/chat-rooms/[roomId]/leave` route preserves existing self-departure after ordinary content access is lost. It exposes only the authenticated member's encrypted leave action and moderator warning. It reveals no inaccessible room name/configuration, messages, count, identities or read state. Canonical departure denials use the same unavailable presentation; operational failures retain retry feedback. Tutor owners cannot leave compulsory memberships, and removed/restricted/banned memberships cannot self-restore or become LEFT.

HTTP POSTs accept only `{token}`, require exact trusted Origin and JSON, enforce bounded payloads/deadlines and return private/no-store projections. The opaque session/action token also provides CSRF protection. No client-supplied identity, role, generation, status or external return URL is trusted. UI pending/live-session guards prevent duplicate clicks and obsolete response effects; server fences remain authoritative.

## Database and files

Additive [migration 022](../db/migrations/022_chat_room_member_rate_limit.sql) adds one independent durable member mutation rate table, with PUBLIC privileges revoked. Default budget: 20 attempts/account/60 seconds, separate from management budgets and shared across instances. This is the genuine schema requirement; no membership/idempotency ledger, new service or second database is introduced. Migrations 001–021 are unchanged; membership history, messages and audits are not rewritten. Apply pending migrations with `npm run db:migrate` on the intended local connection.

Final scope: **12 modified and 18 added files**, with no dependency or lockfile changes:

| Area | Modified | Added |
| --- | --- | --- |
| App | `chat-rooms/page.tsx`, `chat-rooms/[roomId]/page.tsx` | `api/chat-rooms/[roomId]/{join,leave}/route.ts`, `chat-rooms/[roomId]/leave/page.tsx` |
| Directory components | `presentation.tsx`, `session-boundary.tsx` | `membership-actions.tsx`, `membership-context.tsx` |
| Chat domain | `directory-server.ts`, `repository.ts` | `member-action-token.ts`, `membership-{api,repository,service,types}.ts` |
| Tests | `chat-directory-ui.test.ts`, `browser/chat-directory-browser.test.ts`, `integration/chat-migration.test.ts` | `chat-membership{,-api,-ui-react}.test.ts`, `integration/chat-membership.test.ts`, `browser/chat-membership-browser{.test,-fixture}.ts` |
| Configuration/docs/database | `package.json`, `tsconfig.chat.json`, `docs/chat-rooms.md` | This handover and migration 022 |

App, component and domain names are relative to `src/app/`, `src/components/chat-directory/` and `src/lib/chat-rooms/`; test names are relative to `tests/`. Existing management components, permission functions and transaction helpers are unchanged. The only package script addition is `chat:test:membership`.

## Validation

| Command | Actual current-ticket result |
| --- | --- |
| `npm run chat:typecheck` | PASS; final run 10.74 s |
| `npm run chat:test` | PASS; 460/460, 14.13 s |
| `npm run chat:test:db` | PASS; 278/278, 90.61 s |
| `npm run chat:test:directory` | PASS; 23/23, 98.09 s |
| `npm run chat:test:membership` | PASS; 11/11, 44.49 s |
| `npm run lint` | PASS; zero errors, one inherited tutor radio `aria-invalid` warning, 40.62 s |
| `npm run build` | PASS; final production build 15.36 s |

All four suites have zero failures, skips, cancellations or TODOs in their final runs. Both browser suites assert zero JavaScript errors. Times are recorded command elapsed times. Final targeted lint also passed. The PostgreSQL suite exercises canonical races, audits, restrictions, fresh history boundaries, duplicate acknowledgement, session/account fencing and all 28 requested membership vectors. The directory regression suite remains intact apart from its obsolete prohibition on eligible Join actions.

Two initial focused PostgreSQL cases used `assert.rejects` around synchronous token-decoding throws; correcting the test wrappers changed the focused run from 19/22 to 27/27 including migration checks. The first membership browser run passed 7/11 records: its generation expectations missed the canonical leave/moderator increments, and one locator matched Next's route announcer. Tests now capture the actual LEFT generation/version before rejoin and scope feedback to the room card. The account-switch expectation was corrected to authenticated token conflict (409); the original held stale request still must return 409 with exact newer membership/audits unchanged. The complete corrected run passed 11/11 without app changes, longer timeouts or relaxed security assertions.

Focused senior reviews covered ownership, stale generations, exact duplicate acknowledgement, capacity locking, private access, restrictions, account switching and history. They corrected departure-denial disclosure, late async response effects, terminal content clearing, missing stale-metadata fencing and owner-card management navigation. No remaining blockers were found.

Four final screenshots were visually inspected without clipping, overlap or overflow defects: [joined card, 1440 px](../dist/ts-chat-006/screenshots/membership/01-membership-joined-1440.png), [leave confirmation, 1440 px](../dist/ts-chat-006/screenshots/membership/02-leave-confirmation-1440.png), [keyboard/mobile confirmation, 375 px](../dist/ts-chat-006/screenshots/membership/03-membership-mobile-375.png) and [minimal self-departure, 1440 px](../dist/ts-chat-006/screenshots/membership/04-minimal-self-departure-1440.png).

Ignored `dist/ts-chat-006/` holds concise command logs and local screenshots; it is not a committed evidence archive. All database checks used one owned, disposable loopback PostgreSQL container with isolated schemas/accounts. Cleanup passed: zero remaining fixture schemas/clients, exact task container and anonymous volume removed, five original containers and the cached image preserved, no database operations after stop. Owned browser services are closed. No ordinary developer/production database was reset and no real notification provider was used. Unrelated private-messaging, realtime, notification/load and administrator/tutor browser suites were not run.

## Manual verification and limitations

1. On the intended local database, run `npm run db:migrate` to apply migration 022, then `npm run dev`. Sign in as an eligible adult test member and open `/chat-rooms`.
2. Join an eligible public card. Verify its count/Joined state, My Rooms and persistence after signing in again. Open details, cancel Leave (focus returns), then confirm Leave. Rejoin and verify fresh membership state without restored moderator privileges.
3. Repeat from a Not joined search. Confirm search/filter/sort criteria survive and the joined room disappears. Verify full/locked/approval/private restrictions and tutor-owner Manage room protection.
4. Keep two tabs open. Leave/rejoin in one, then submit the other's original leave: it must conflict without removing the newer membership. After ordinary content access is revoked, check `/chat-rooms/[roomId]/leave` exposes only self-departure when canonically allowed. Check keyboard controls and the 375 px layout.

The history boundary uses the current next sequence: previous-membership and absent-period messages remain unavailable, without deleting historical authorship. There is no message composer/history interface, membership approval/application/invitation workflow, participant list, presence or group notifications. Full production load and accessibility certification are not claimed.

TS-CHAT-006 is ready for TS-CHAT-007 invitation work; approval/invitation actions remain deferred. Suggested commit: `feat(chat): implement secure room joining, leaving and rejoining`. Suggested PR title: `TS-CHAT-006 — Chat Room Membership`.
