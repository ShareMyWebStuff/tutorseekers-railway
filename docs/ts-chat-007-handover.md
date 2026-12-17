# TS-CHAT-007 — Room invitations and membership approval

Completed 17 December 2026 against clean local/GitHub `main` at `18c9976f9a3cabd47dfc1fe9d90f41191868f387`, containing completed TS-CHAT-006. Feature branch: `feature/ts-chat-007-invitations-and-approvals`. Results below are actual current-ticket runs.

## Implementation and permissions

Approval-required room cards/details gain explicit Request to join and self-only Cancel request. Requests remain pending until an authorised manager approves or declines them. Declined requests require a new explicit application after the default 24-hour cooldown. Pending applicants receive no membership or message access.

The Invitations directory page separates received invitations and own applications, with an authoritative actionable count and bounded pagination. Tutors and administrators use their existing room management pages for request review, invitation history/revocation and relationship-limited recipient search. Only approved display names/account types are shown; emails, authentication account IDs and sensitive profiles are excluded. Discovery requires a currently authorised direct-messaging relationship, so administrator oversight alone supplies no arbitrary account search.

Invitations default to seven days, grant no membership/reserved place and require explicit recipient acceptance. Acceptance revalidates the inviter's current invitation authority and approval authority where applicable. Decline/revocation/expiry are terminal; a default 24-hour recipient decline cooldown prevents immediate reinvitation. Durations and independent bounded rate lanes are centralised in `invitation-config.ts` with validated repository options.

Opaque tokens bind the current account/session, room, action, workflow version and original membership fence. Atomic admission reuses canonical room/capacity/history infrastructure and safely reactivates only unchanged voluntary LEFT memberships as ordinary members. Concurrent final-slot decisions cannot overfill a room. Old workflows cannot restore bans, restriction layers, removed memberships or former moderator powers; new admission establishes a fresh message-history boundary. Competing pending records resolve on admission. Private invitation metadata is available only to its currently authorised recipient or manager.

HTTP follows existing Better Auth, exact Origin/JSON, bounded transport, strict input, no-store, safe error and transactional audit conventions. Client bodies contain only an opaque action token. Existing directory/search and live session/presentation fences protect pending forms, portals and asynchronous responses.

## Database and changed files

Additive [migration 023](../db/migrations/023_chat_room_invitations_and_requests.sql) adds two durable workflow tables and a separate rate-budget table, protected identity foreign keys, pending uniqueness, bounded lookup indexes, transition/version guards and workflow audit events. Narrow account/profile eligibility invalidation triggers prevent old pending consent reviving after eligibility is restored; system invalidation uses a truthful null actor. Existing migrations and stored memberships/messages remain intact. Apply pending migrations with `npm run db:migrate` on the intended connection.

Scope: **17 modified and 23 added files**, with no dependency or lockfile changes:

| Area | Modified | Added |
| --- | --- | --- |
| App | Tutor/admin room detail pages; member directory/detail pages | Member invitations page; own list, manager list, recipient lookup and action API routes |
| Components | Directory presentation; tutor room-detail footer | `chat-directory/workflow-{actions,presentation,server}.tsx` |
| Domain | Canonical `repository.ts`, audit event types | `invitation-{api,config,repository,service,token,types}.ts` |
| Tests | Directory navigation assertion, membership action/navigation regression, bounded administrator diagnostics, migration inventory | Invitation unit/API/SSR/React/PostgreSQL tests and browser fixture/suite |
| Docs/config/database | Chat, tutor and administrator guides; workflow script/typecheck includes | This handover and migration 023 |

Existing permission functions, transaction helpers, management/session boundaries and migrations 001–022 are unchanged. Canonical admission adds only shared capacity access, consent-authorised admission and competing-workflow resolution; older populated migration fixtures remain supported. The only script addition is `chat:test:invitations`.

## Validation and review

| Command | Actual current-ticket result |
| --- | --- |
| `npm run chat:typecheck` | PASS; final complete run 10.92 s |
| `npm run chat:test` | PASS; 495/495, 12.73 s |
| `npm run chat:test:db` | PASS; 303/303, 108.36 s |
| `npm run chat:test:membership` | PASS; 11/11, 49.36 s |
| `npm run chat:test:invitations` | PASS; 10/10, 84.33 s |
| `npm run lint` | PASS; zero errors, one inherited tutor radio `aria-invalid` warning, 38.48 s |
| `npm run build` | PASS; 27.45 s |

The unchanged directory browser suite passed **23/23** in 107.28 s. Selected existing tutor scenarios A/C/H/L passed **5/5 records** in 33.24 s. Times are recorded command elapsed times.

First focused PostgreSQL run passed 25/25 including migration checks. Review added issuer-authority, count-policy, two-manager/final-slot and expiry-during-admission cases. The full 303-record run passed before the last expiry case was added; the final focused invitation file passed **26/26** in 10.84 s on final source. Its controlled 0.8-second audit delay proves that expiry at the final conditional update rolls back the membership and all new audits. Final typecheck and targeted repository/browser/diagnostic lint passed after their changes; successful full suites were not repeated. All seven required final checks pass; their suites and the directory/focused suites have zero failures, skips, cancellations or TODOs. Invitation, membership and directory browser suites retain strict zero-JavaScript-error assertions.

Early invitation and membership browser attempts exposed real existing rate limits and gaps in observing native navigation. Membership retries now retain the already selected read URL/fragment and replay only that GET after an observed session 429, never a confirmed successful POST. Invitation tests leave bounded headroom using only their owned tutor-read counter and PostgreSQL window deadline; an exhausted manager-page probe must return a real 429 before retry. No rate counter/limit/clock reset, longer timeout or relaxed permission/privacy/zero-error assertion was used to pass the final runs.

**Known existing regression:** selected administrator A/B/O finished **2/4 records passing** in 28.04 s. A and B pass; O's private-data assertions pass, but its final strict accumulated JavaScript check fails (and fails the parent) on four React #419 recoveries from older denied-page `notFound()`/Suspense flows. The first diagnostic attempt recorded seven such recoveries. B's denial paths reach the unchanged administrator guard before the new workflow section can be instantiated; no server/database error or permission bypass was observed. The error assertion remains intact, and bounded redacted samples were added to the existing fixture. This is reported as a failure, not a passing administrator suite.

The [existing main CI run](https://github.com/ShareMyWebStuff/tutorseekers-railway/actions/runs/50174225717) also failed before this ticket: `realtime-provider.test.ts` hits a null pathname in the unchanged navbar, and `messaging-live-state.test.ts:177` expects six events but observes seven. Those unrelated source/tests are unchanged. The PR reports its own latest CI status and any matching baseline failures separately.

Focused review corrected stale creation-token reopening after cancellation/revocation, competing workflows surviving public admission, current-actionable count parity, expiry during admission, stale navigation metadata, missing directory badges/return criteria and full-room lookup feedback. Original membership, current recipient/manager authority, consent, capacity, private metadata, history and audit rollback were independently reviewed without remaining ticket-specific security blockers.

All four final local captures were visually inspected without clipping, overlap or overflow defects: [approved membership, 1440 px](../dist/ts-chat-007/screenshots/invitations/01-approved-membership-1440.png), [private invitation, 1440 px](../dist/ts-chat-007/screenshots/invitations/02-private-invitation-1440.png), [keyboard approval, 375 px](../dist/ts-chat-007/screenshots/invitations/03-mobile-approval-375.png), [mobile invitation, 375 px](../dist/ts-chat-007/screenshots/invitations/04-mobile-invitation-375.png). These ignored captures are local, not a committed evidence archive.

Checks used an owned disposable loopback database, isolated schemas/fictional accounts and existing actual Better Auth/browser infrastructure. Cleanup passed: zero fixture schemas/clients; the exact task container/anonymous volume and owned web services are gone; five original containers and the cached image are preserved; no database operation occurred after stop. No normal developer/production database was reset or real notification provider used. Unrelated messaging benchmarks, pressure tests and full notification suites were not run locally.

## Manual verification and limits

1. Apply pending migrations with `npm run db:migrate`, start `npm run dev` and sign in as an eligible adult. Open an approval-required room, request membership and verify pending status without access. Cancel it, or approve it from the owning tutor's Membership requests section; confirm My Rooms shows admission. Confirm a decline leaves no membership and enforces the cooldown.
2. As an authorised manager with an existing permitted direct-messaging relationship, search the member's display name under Invite members in a private room. Send an invitation. As the recipient, open Invitations, accept and verify My Rooms; separately test decline and manager revocation without membership creation.
3. Check another account cannot see/accept the invitation, and room suspension, eligibility loss, blocks, expiry and membership restrictions prevent admission. Check stale actions after cancellation/revocation and competing final-capacity approvals. Returning former members receive a fresh history boundary and ordinary role.
4. Check preserved directory filters, accessible success/error feedback, keyboard confirmation/cancellation and the mobile layout.

No group message/history interface, participant list, realtime invitation updates, external email/push/SMS, files, video or subscription features are added. Arbitrary member-directory discovery is intentionally unavailable. Full production load testing and accessibility certification are not claimed.

Ready for independent senior review and TS-CHAT-008 within these boundaries, with the legacy browser/CI failures above explicitly outstanding. No deployment or merge is performed. Commit, remote branch, pull request and latest CI status are reported with the GitHub handover.
