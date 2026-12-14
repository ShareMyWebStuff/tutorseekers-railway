# TS-MSG-003 implementation handover

Completed verification: 14 December 2026. The combined tests, database suites, messaging and realtime browser suites, builds and static checks pass. Changes remain local and uncommitted; no GitHub push or Railway deployment was performed.

## Delivered functionality and missing TS-MSG-002 work

The authenticated `/messages` workspace now supports inbox search, All/Unread/Archived filters, recipient search, direct and supervised enquiries, chronological message history, replies, first-unread navigation, personal archive/restore and refresh. Data comes from PostgreSQL through the existing Better Auth actor and messaging permissions.

TS-MSG-002 repository foundations existed, but its nine public messaging operations were missing. This change adds thin route handlers, explicit browser DTOs, authorized SQL projections/search, current recipient/reply capabilities, persistent rate limits and transactional `message.created`/`message.read` publication. API/database and UI files are identified separately below. No duplicate messaging schema, authentication system, broker or browser messaging socket was introduced.

**Dependencies added:** none. `package.json` adds only explicit local fixture and browser-test commands; existing React, Next.js, Radix, Lucide, Better Auth, PostgreSQL and Playwright dependencies are reused.

**Database change:** additive migration `007_messaging_api_limits.sql` adds only fixed per-user/action rate-limit rows with bounded counters and expiry/reset. Migration 006 and existing eligibility/guardian records are unchanged. The explicit local fixture creates its ownership manifest only in the approved local fixture database.

## API and security boundary

| Operation | Endpoint |
| --- | --- |
| Eligible tutors and own supervision choices | `GET /api/messaging/recipients` |
| Inbox summaries/search/filters | `GET /api/messaging/conversations` |
| Initial message | `POST /api/messaging/conversations` |
| Conversation and current reply eligibility | `GET /api/messaging/conversations/[conversationId]` |
| Bounded chronological history | `GET /api/messaging/conversations/[conversationId]/messages` |
| Reply | `POST /api/messaging/conversations/[conversationId]/messages` |
| Authoritative own cursor/count | `PATCH /api/messaging/conversations/[conversationId]/read` |
| Personal archive/restore | `PATCH /api/messaging/conversations/[conversationId]/archive` |
| Aggregate unread counts | `GET /api/messaging/unread-count` |

See [request/response details and limits](messaging.md#authenticated-http-api). SQL applies authorization, metadata search, folder and unread predicates before keyset pagination. Search uses an encoded `X-Messaging-Search` header, keeping private terms out of URLs. Histories support mutually exclusive `beforeSequence`/`afterSequence`; bigint sequences remain decimal strings.

Mutations require trusted origin, safe fetch metadata, JSON, exact input fields and bounded UTF-8 bodies. Sessions/current permissions are checked on the server; optional expected-user/session hints reject account-switch mismatches without granting authority. Responses are `no-store` and generic errors expose no protected identities, emails, eligibility evidence, other members' read positions or database records. Idempotent UUID retries avoid duplicate writes. Minimal PostgreSQL signals share the persistence transaction; failed transactions and unchanged read cursors publish nothing.

## Interface, accessibility and privacy

- Ink navy, beacon gold and warm ivory form a restrained workspace with initials, subtle borders, readable plain text, date separators and semantic timestamps. Existing site header/footer and the unchanged global navbar badge remain.
- Desktop uses independently scrolling list/history columns, approximately 34%/66%; mobile/tablet use a single selected pane with Back to messages. Viewport-aware sizing, wrapping and bounded composer growth avoid horizontal overflow and keep controls reachable.
- Dialog and combobox provide labels, keyboard selection, focus trapping/restoration, validation focus, discard confirmation, counters and scoped status/error announcements. Enter inserts a newline; Ctrl/Cmd+Enter submits outside IME composition. Successful create/reply focus is handled explicitly.
- Eligible adult students/guardians can initiate approved tutors; verified tutors can reply to authorized existing conversations. Guardians choose their own enquiry or an authorized linked student. Minors require a currently verified selected guardian; intended supervised participants are shown and eligibility is rechecked on send.
- Only contiguous displayed incoming progress advances reads, after 450 ms batching. Hidden documents, inert/obscured history, off-viewport points and unloaded gaps cannot consume unread history. First-unread navigation pages forward through large unread ranges. Sending or archiving alone does not read incoming messages; server cursors are monotonic and authoritative.
- Drafts are bounded, per-conversation, account/session-scoped memory. Logical retries reuse their UUID; changed content gets a fresh UUID. Sign-out, identity/access changes and leaving Messages erase private state. No private draft storage or content URLs are added. Next.js Activity hide cleanup removes private cached route DOM; resuming requires fresh session validation. Native history selection avoids retaining a separate route snapshot for every conversation.

## Local setup and a two-account exchange

Follow the [exact local fixture setup](messaging.md#explicit-local-demonstration-accounts), including its PowerShell password handling. Use a separate loopback database named `tutorseekers_messaging_development`, preserve the ordinary `.env`/database, and explicitly point both this shell's `DATABASE_URL` and `MESSAGING_SEED_DATABASE_URL` at that separate database. Provide `MESSAGING_SEED_PASSWORD` privately. Run `npm run db:migrate`, `npm run messaging:seed:local`, clear the password variable, then `npm run dev:all`.

The eight fictional accounts, their purposes and safety/refusal rules are listed in that guide. The fixture uses supported Better Auth registration/hashing, creates current eligibility only for owned fixtures, is repeatable and does not print credentials. It is never invoked by startup, migration or deployment.

1. Use independent browser profiles: Alex (`ts-msg-003.student@example.test`) and Rowan (`ts-msg-003.tutor@example.test`), with the privately chosen fixture password.
2. Alex: Messages → New message → search **Rowan** → choose tutor → enter subject/body → Send message.
3. Rowan: open or explicitly refresh Messages, select the new conversation and Send reply.
4. Alex: refresh the conversation, display the incoming reply, then reload to verify the persisted cursor. Archive/restore it and confirm Rowan's archive state is independent.
5. Use Jamie/Taylor to inspect supervised messaging; Casey's unrelated guardian account must not access that history. Exercise the seeded long history and first-unread action.

For isolated automation, follow [database-test setup](messaging.md#local-verification-and-deployment) and [browser setup](messaging.md#messaging-browser-verification-and-realtime-limits). Set test database URLs privately; the harness never falls back to ordinary `DATABASE_URL`.

## Validation record

| Check | Completed evidence |
| --- | --- |
| Clean dependency installation | `npm ci` PASS; 702 packages at the recorded checkpoint |
| Combined unit suite | `npm test`: 481 PASS, zero failures/skips |
| Focused messaging suite | `npm run messaging:test`: 94 PASS |
| Focused client/history checks | Actual React DOM client suite: 22 PASS; actual history geometry/Activity suite: 8 PASS |
| Messaging integration | 56 PASS against isolated real PostgreSQL |
| Realtime integration | 30 PASS against its separate isolated database |
| Realtime standalone suite | 352 PASS |
| Types, lint and build | Full repository lint, messaging/realtime server/client type checks, realtime build and production Next.js build PASS |
| Explicit seed CLI | Invoked twice successfully: 8 accounts, 5 conversations, 77 messages, zero retained sessions; fixture safety/integrity tests PASS |
| Combined development startup | `dev:all` PASS; web available, realtime `/health` and `/ready` 200, unauthenticated private API 401 |
| Fixture/resource cleanup | Zero temporary schemas or remaining connections in all three disposable databases; local fixture counts rechecked; task-created Docker container removed |
| Realtime benchmark | Both implementations, three samples each at 1,000/2,000/4,000/8,000/20,000 simulated connections PASS |
| Messaging benchmark | 1,000 users, 10,000 conversations, 100,000 messages; actual inbox projection samples 25.61/28.91/23.02 ms |
| Final messaging browser suite | 16 PASS on the final production build, with realtime unavailable; zero failures/skips |
| Realtime browser regression | 15 PASS on the same production build, including independent devices, recovery, revocation and both sign-out controls |

Benchmark measurements are synthetic local observations, not production capacity guarantees. Reproduction and aggregate artifact paths are documented in [messaging performance](messaging.md#local-verification-and-deployment) and [realtime benchmark instructions](realtime-benchmark.md).

Nine final fictional-fixture captures under ignored `dist/messaging-browser/screenshots/` were visually reviewed: `desktop-inbox.png`, `desktop-new-message.png`, `desktop-conversation.png`, `desktop-supervised-conversation.png`, `conversation-390.png`, `conversation-768.png`, `mobile-inbox-390.png`, `mobile-dialog-390.png` and `mobile-long-text-390.png`. The final run verifies a valid 150-codepoint subject and 10,000-codepoint reply, keyboard scrolling of the bounded subject, useful mobile history space and a visible Send reply button. Coverage includes 360/390/768/1024/1440px widths, independent-account exchange, supervision, unread gaps, lost-acknowledgement retry, denied-access erasure, browser Back/Forward, leaving Messages, stale responses and account switching. No private trace, cookie, credential or real-member capture is recorded.

## Limitations and TS-RT-006 readiness

Messaging remains usable with realtime unavailable and uses explicit refresh. Live global unread counts belong to TS-RT-006, incoming browser messages to TS-RT-007, and durable missed-event recovery to TS-RT-008. No email notifications, attachments, typing/online state, public read receipts, body search or encryption claims are added. Public eligibility/onboarding and guardian verification journeys remain outside this ticket.

Browser checks use installed Chromium/Edge with responsive viewport emulation. Keyboard, focus, labels, validation and read visibility are tested; no formal accessibility certification or physical-device screen-reader audit is claimed. No credentials, normal environment files, dependency lockfile or prior migrations were changed.

The persisted API, authoritative unread queries, current permission checks, minimal committed signals and account-scoped UI provide the integration points for TS-RT-006. Its browser delivery/authorization work remains outstanding; the current listener intentionally consumes messaging signals without distributing them to browsers.

## File inventory at this review checkpoint

Created API/database/contracts:

- `db/migrations/007_messaging_api_limits.sql`
- `shared/messaging.ts`
- `src/lib/messaging/api.ts`
- `src/lib/messaging/api-runtime.ts`
- `src/lib/messaging/views.ts`
- `src/app/api/messaging/recipients/route.ts`
- `src/app/api/messaging/conversations/route.ts`
- `src/app/api/messaging/conversations/[conversationId]/route.ts`
- `src/app/api/messaging/conversations/[conversationId]/messages/route.ts`
- `src/app/api/messaging/conversations/[conversationId]/read/route.ts`
- `src/app/api/messaging/conversations/[conversationId]/archive/route.ts`
- `src/app/api/messaging/unread-count/route.ts`

Created UI/client:

- `src/app/messages/messages-workspace.tsx`
- `src/components/messaging/common.tsx`
- `src/components/messaging/conversation-list.tsx`
- `src/components/messaging/message-history.tsx`
- `src/components/messaging/new-message-dialog.tsx`
- `src/components/messaging/recipient-combobox.tsx`
- `src/components/messaging/reply-composer.tsx`
- `src/components/ui/dialog.tsx`
- `src/hooks/messaging/use-conversation.ts`
- `src/hooks/messaging/use-conversations.ts`
- `src/hooks/messaging/use-cooldown.ts`
- `src/hooks/messaging/use-message-drafts.ts`
- `src/hooks/messaging/use-request-scope.ts`
- `src/lib/messaging/client/api.ts`
- `src/lib/messaging/client/capabilities.ts`
- `src/lib/messaging/client/errors.ts`
- `src/lib/messaging/client/formatting.ts`
- `src/lib/messaging/client/read-progress.ts`

Created fixtures/tests/documentation:

- `scripts/lib/local-messaging-fixture.ts`
- `scripts/seed-local-messaging.ts`
- `tests/browser/messaging-browser.test.ts`
- `tests/integration/messaging-api.test.ts`
- `tests/integration/messaging-publication.test.ts`
- `tests/integration/messaging-seed.test.ts`
- `tests/messaging-api-guards.test.ts`
- `tests/messaging-client.test.ts`
- `tests/messaging-history.test.ts`
- `tests/messaging-seed.test.ts`
- `tests/realtime-messaging-events.test.ts`
- `docs/messaging-implementation.md`

Modified API/realtime integration:

- `src/lib/messaging/repository.ts`
- `src/lib/messaging/service.ts`
- `shared/realtime/database-event-types.ts`
- `shared/realtime/database-events.ts`
- `shared/server/realtime-event-publisher.ts`
- `realtime/src/notifications/dispatcher.ts`
- `realtime/src/notifications/handlers.ts`

Modified UI/auth lifecycle:

- `src/app/messages/page.tsx`
- `src/components/realtime/auth-invalidation.ts`
- `src/components/realtime/realtime-provider.tsx`

Modified tests/tooling/documentation:

- `README.md`
- `docs/messaging.md`
- `docs/realtime.md`
- `package.json`
- `tsconfig.messaging.json`
- `benchmarks/messaging.ts`
- `tests/browser/realtime-browser.test.ts`
- `tests/integration/realtime-notifications.test.ts`
- `tests/messaging-test-helpers.ts`
- `tests/realtime-event-parser.test.ts`
- `tests/realtime-event-publisher.test.ts`
- `tests/realtime-provider.test.ts`
