# TS-CHAT-005 — Room search, filtering and secure pagination

Completed on 17 December 2026 against clean `main` at reviewed commit `0df005ecf25f5959190794b01a51dc8aeb33f8c1`. All six required commands pass. Historical ticket results are not counted as current passes.

## Implementation

The existing member directory gains explicit keyword submission, subject/education-level/visibility/availability/membership filters, four sorts, individually removable criteria and Clear all. URL state survives refresh, browser navigation and room details. Changed criteria reset pagination while preserving the selected section.

Every whitespace-separated search term must occur in an authorised room field or approved tutor display name. Search uses literal text, including `%`, `_`, backslashes, apostrophes and Unicode. Query text is NFC-normalised, trimmed and whitespace-collapsed, with a 100-codepoint limit. Cursors bind the exact normalised criteria bytes, including effective sorting and excluding the cursor itself; case variants may safely require a fresh page even though matching is case-insensitive.

Subject/level suggestions derive from authorised section metadata, with normalised distinct values and a bounded list plus manual entry. No shared authoritative catalogue exists; tutor form hints remain hints rather than a competing taxonomy.

## Privacy and database decisions

Existing session, adult eligibility, audience, owner verification, membership restriction, private-room concealment and bilateral owner-block policies apply before search, filter options and pagination. Subject/level suggestions cannot reveal inaccessible rooms. Viewing/searching does not join rooms or alter read state. Existing archived-history rights and management authority separation remain unchanged.

Capacity filters execute indexed active-membership lookups before the final page limit; ordinary results keep bounded membership aggregation. Full rooms retain existing members' access. Locked rooms are distinct from active full/available rooms. No total count is added solely for presentation, and no online counts are shown.

No new migration, dependency or service is needed. Six actual query plans on 124 synthetic rooms and 823 memberships took 0.514–2.915ms in the full PostgreSQL run. They cover keyword, combined filters, availability, tutor discovery, options and keyset continuation. Existing membership indexes support capacity filtering, and its count is reused for display. Options are limited to 51 candidates per field to return 50 suggestions plus truncation flags. This small fixture does not establish production load performance or justify a new index.

The identical-timestamp fixture briefly disables only its own schema's named room guard in one transaction to seed 26 synthetic timestamp ties, restores it before commit and all application reads, and then verifies that an immutable timestamp update again fails with `23514`. No production guard or ordinary database is altered.

## Files changed

Twelve existing files are modified: the directory page, room presentation, directory types/validation/cursor/repository, existing directory unit/UI/PostgreSQL tests, the two existing directory browser files and `docs/chat-rooms.md`. Three files are added: `search-controls.tsx`, `search-field.tsx` and this handover. Navigation, authentication, canonical permissions, the session boundary, management components, migrations, package manifests and historical handovers remain unchanged.

## Validation

| Command | Actual current-ticket result |
| --- | --- |
| `npm run chat:typecheck` | PASS, including final Unicode input guards |
| `npm run chat:test` | 432/432 PASS; final guard assertions also pass all 8 focused UI tests |
| `npm run chat:test:db` | 256/256 PASS, including 39 directory records |
| `npm run chat:test:directory` | 23/23 PASS: 22 original/discovery scenarios and parent, zero JavaScript errors |
| `npm run lint` | PASS: zero errors, one inherited warning in unchanged tutor form; final changed files also pass targeted lint |
| `npm run build` | PASS after final Unicode input-guard correction |

Current logs, representative query plans and a small screenshot set use ignored `dist/ts-chat-005/`. The existing directory browser suite is extended; no independent browser infrastructure or unrelated benchmark suite is introduced.

Review corrected browser/server Unicode-count disagreement, native input guards that could truncate decomposed Unicode, and deterministic suggestion ordering. Cursor fingerprints retain exact canonical case-preserved bytes rather than assuming JavaScript and PostgreSQL case folding are identical. Full PostgreSQL checks include all four sort orders with actual name/timestamp ties, pre-pagination filtering, exact private-name searches, hidden-option concealment and unchanged membership/read/audit/notification state.

The first browser run passed 19/23 records: its global CSS filter selector matched a visible form and a transient hidden server-rendered copy, causing two filter scenarios and one dependent scenario to fail along with the parent. The helper now requires one visible named form and scopes its filter controls there. Global hidden-option checks, full-response privacy checks, keyboard/focus assertions and zero-JavaScript-error checks remain intact. No timeout or retry budget changed. The final complete run passes 23/23 with zero failures, skips, cancellations or TODOs.

Representative [desktop search](../dist/ts-chat-005/screenshots/07-search-desktop-1440.png) and [mobile filters](../dist/ts-chat-005/screenshots/08-filters-mobile-375.png) screenshots were visually inspected with no defects found. The existing six directory screenshots are also retained in that folder. Browser checks cover 320/375/768/1440px, combined filters, removable criteria, no-results, four sorts, pagination, details return, refresh/Back and private-room concealment.

Exact disposable-resource cleanup passed: owned container/volume removed, zero remaining clients/fixture schemas, test ports free, and all five original containers plus the cached image preserved. No ordinary developer/production data was edited and no real notifications were sent. Final Git/index/scope/link checks are recorded in `dist/ts-chat-005/review.log`. Unrelated messaging, realtime, email, push, administrator and tutor browser suites and full load tests were not run.

## Manual verification and limitations

Sign in with an eligible local test account and open Chat Rooms. Submit a keyword, combine filters, remove one criterion, clear all, change sort, page forward, open a room and return. Refresh and browser Back/Forward must preserve supported state. Compare a non-member's exact private-room search with an authorised member's My Rooms search. Check the filter controls with keyboard navigation at 320/375/768/1440px.

Suggestions are bounded rather than an exhaustive catalogue. The page reports bounded results rather than a platform-wide total. Joining/leaving, invitations, approvals, group messaging, presence and notifications remain deferred. Full production performance and accessibility certification are not claimed.

Ready for TS-CHAT-006. All 18 acceptance criteria are covered by the implementation, targeted tests and focused root/independent domain review. Nothing is pushed or deployed.

Suggested commit: `feat(chat): add room search, filtering and secure directory pagination`.
