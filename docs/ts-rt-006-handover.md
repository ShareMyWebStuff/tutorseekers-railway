# TS-RT-006 handover: live unread counts

Verified on 14 December 2026. Changes are local; no commit, push, deployment or live Railway change has been performed. Actual validation results are listed below.

## Implementation and event flow

The Messages navbar now displays the authenticated member's authoritative **unread message** total across the application. One shared provider per tab retrieves PostgreSQL totals, refreshes after private invalidations/local reads and clears its state on identity changes. Existing inbox, archive restoration and Unread-filter behavior remain in place. No dependency was added.

1. The existing messaging transaction persists a message/read advancement and publishes `message.created` or `message.read`; PostgreSQL delivers after commit.
2. The existing realtime listener/dispatcher uses its bounded query pool to resolve current authorized affected application users.
3. Existing authenticated user rooms receive only `message:unread-count-changed` with the exact payload `{version:1}`.
4. `UnreadMessageCountProvider`, mounted inside `RealtimeProvider`, coalesces invalidations and calls the existing authenticated `GET /api/messaging/unread-count` endpoint.
5. `useUnreadMessageCount()` shares the resulting decimal-string totals with the navbar and other consumers. Browser state never increments/decrements counts to infer authority.

The production server-to-client event map is closed and typed. No client-to-server unread event was added; `system:ping` and typed test-only events remain supported. No raw PostgreSQL envelope, count, room name, message, subject, sender or read receipt is forwarded.

## SQL authorization, permissions and deployment

Created-message lookup matches both message and conversation IDs, resolves protected messaging identities to Better Auth user IDs and excludes the sender. Read lookup requires that reader's current participant record, an existing referenced sequence and a committed cursor at least as advanced as the event. Duplicate/delayed signals only request a fresh total. Eligible supervising guardians are included; unrelated, removed, deleted or currently unauthorized users are excluded.

The existing central SQL permission policy is extracted to framework-independent `shared/server/messaging-access-sql.ts`; its old application path reexports it. Set-based correlated lookup uses the same direct/supervised arrangements, current restrictions and block rules. No separate permission matrix, per-socket lookup, message-body read or new query pool was introduced. Production queries retain the existing authentication pool's bounded driver/server deadlines.

Apply pending migrations through the normal `npm run db:migrate` release step:

- **008** adds an independent fixed `unread` rate-limit action: 600 refreshes per member per minute. It reuses existing rate rows and stores no unread counter.
- **009** adds transactional targeted access-change notifications for eligibility, verified supervision, membership, supervised blocks, restricted-conversation boundaries and affected user changes/deletion. Harmless metadata, archive and read changes do not generate these additional signals. Existing `user.access_changed` handling revalidates sessions before requesting count refreshes.

Update a restricted realtime principal with the exact [column-level grants](realtime.md#database-permissions). It needs identifier/ownership/membership and policy columns, including `conversation_participant.participantType`; it does not need message bodies, subjects, names/emails, session tokens or messaging writes. Readiness fails closed when required columns or enabled access triggers are missing. The web migration principal performs migrations; realtime does not.

There are no new production environment variables, services or Railway resources. Existing database/origin/public realtime configuration remains required; see [environment settings](realtime.md#environment-variables) and [deployment ordering](realtime.md#railway-deployment). Test-only reserved URLs are documented with the browser commands.

## Provider, badge and recovery behavior

The provider preserves Server Component layout/Suspense behavior and creates no second socket. Multiple components share one count request/state. A 200 ms debounce, one-second maximum coalescing wait and minimum request spacing bound event bursts. Only one request is active; invalidations arriving during it retain a trailing refresh. Retry state is bounded, temporary failures use finite backoff/jitter, and HTTP 429 respects `Retry-After` without consuming normal inbox browsing capacity.

Unknown differs from confirmed zero; safe previous values remain during temporary refresh/failure. The visual badge shows `0`, exact values through `99`, then `99+`. Accessible labels retain the actual bigint-safe count and correct singular/plural wording. Anonymous visitors keep Sign In and make no private count request. Counts and errors are not persisted in browser storage.

All valid tabs/devices for the same application user receive the room invalidation. Local successful reads also refresh the originating browser when realtime is unavailable. Sign-out/account switching abort requests, remove subscriptions/timers and prevent obsolete responses restoring another identity's count. Auth failures clear private data and revalidate through Better Auth; messaging restrictions do not sign out an otherwise valid account.

Routine authentication invalidations reuse the existing shared session lifecycle and coalesce count refreshes. The unread provider performs its own fresh confirmation only for suspension recovery or a count request rejected with HTTP 401, sharing any confirmation already in flight. A same-account confirmation does not issue a second session-atom fetch. This avoids multiplying authentication requests across tabs while retaining fresh checks at private-state recovery boundaries.

Connection/reconnection, online recovery and appropriate visibility recovery refetch current totals without polling counts continuously. After a PostgreSQL listener outage, successful session reconciliation precedes invalidation of a finite trusted connected-user snapshot in yielding batches of 100, with current readiness and shutdown checks. No unrelated users are scanned for an ordinary message and no offline event backlog is retained. See [live count lifecycle](realtime.md#live-unread-counts).

## Validation and captures

These suites overlap; their counts must not be added together.

| Check | Actual result |
| --- | --- |
| `npm ci`, lint | PASS |
| Full standard automated suite | 546 PASS |
| Messaging / realtime focused suites | 153 PASS / 358 PASS |
| Application, messaging and realtime/server/client type checks | PASS |
| Standalone realtime build / production Next.js build | PASS / PASS |
| Real messaging / realtime PostgreSQL integration suites | 87 PASS / 30 PASS |
| Messaging browser suite with realtime unavailable | 20 PASS |
| Live messaging browser suite with actual PostgreSQL/realtime | 12 PASS |
| Existing realtime browser suite | 15 PASS, including polling fallback with the unchanged one-ticket assertion |
| Messaging benchmark | PASS: 1,000 members, 10,000 conversations, 100,000 messages; recipient SQL 0.428 ms, read-recipient SQL 0.402 ms |
| Realtime scheduler benchmark | PASS through 20,000 simulated connections |

The integration tests cover committed delivery, own-reader privacy across sessions, sender exclusion, supervision/current restrictions, archive restoration, rollback/idempotency, listener-only recovery, targeted permission changes and minimal-role grants. Browser checks cover Dashboard updates, bursts, real reads, tabs/devices, outage/restart/recovery, account isolation and responsive badge states. Benchmarks are synthetic local observations and do not establish production capacity. Reproduction details are in [messaging verification](messaging.md#local-verification-and-deployment) and [scheduler benchmarks](realtime-benchmark.md).

All temporary service/browser processes and fixture schemas were cleaned up. The task-owned disposable database container was stopped and automatically removed; no listeners remain on test ports 3000, 3001 or 64643. The ordinary environment file, normal database, previous migrations and dependency lockfile were unchanged.

Fifteen fictional-fixture captures were generated and reviewed. They are ignored local artifacts, with no credential, cookie, private response or network trace retained:

| Width | Zero | Positive | 99+ |
| --- | --- | --- | --- |
| 360 | [Capture](../dist/messaging-live-browser/screenshots/navbar-zero-360.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-positive-360.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-large-360.png) |
| 390 | [Capture](../dist/messaging-live-browser/screenshots/navbar-zero-390.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-positive-390.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-large-390.png) |
| 768 | [Capture](../dist/messaging-live-browser/screenshots/navbar-zero-768.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-positive-768.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-large-768.png) |
| 1024 | [Capture](../dist/messaging-live-browser/screenshots/navbar-zero-1024.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-positive-1024.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-large-1024.png) |
| 1440 | [Capture](../dist/messaging-live-browser/screenshots/navbar-zero-1440.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-positive-1440.png) | [Capture](../dist/messaging-live-browser/screenshots/navbar-large-1440.png) |

## Manual verification and remaining work

Follow the [guarded fictional-account setup](messaging.md#explicit-local-demonstration-accounts) in its dedicated local database, including privately supplied credentials, normal migration application and `npm run messaging:seed:local`. Do not use a normal developer/production database or modify the ordinary `.env`. Start the existing application services with `npm run dev:all` and verify `/health` and `/ready`.

1. Sign in as fictional Alex and Rowan in independent browser profiles; open a second Alex tab/session. Keep Alex on Dashboard and note the initial Messages count.
2. Rowan sends an authorized reply through Messages. All Alex tabs should update without refreshing; Rowan's own sent message must not increase Rowan's total. Send several replies to check the final authoritative total.
3. Alex opens/displays incoming history. After persisted read advancement, the global count decreases in all Alex sessions. Unread-filter removal must retain the selected history, draft and URL.
4. Check the supervised fixture with its authorized guardian; the unrelated guardian must receive no private invalidation. Check archive restoration and sign-out/account switching using the existing fixture guide.
5. Use the documented isolated [fallback/live browser commands](messaging.md#messaging-browser-verification-and-realtime-limits) for controlled service/listener/offline recovery and permission-change checks. The live harness command is `npm run messaging:test:live`; it owns its random schema and temporary services.

Live history insertion, previews and conversation reordering remain TS-RT-007. General durable replay/missed-message history remains TS-RT-008. Invalidations are best effort and recovery refetches totals; no outbox, broker, cached count, presence, typing, public read receipts, sounds, email or push delivery is added. The authenticated event/store/provider boundaries are ready for TS-RT-007.

## Exact file inventory

Created:

- `db/migrations/008_unread_refresh_rate_limit.sql`
- `db/migrations/009_messaging_unread_access_notifications.sql`
- `realtime/src/notifications/messaging-store.ts`
- `shared/server/messaging-access-sql.ts`
- `src/components/messaging/unread-count-bindings.tsx`
- `src/components/messaging/unread-count-provider.tsx`
- `src/components/messaging/unread-message-badge.tsx`
- `src/hooks/messaging/use-unread-count.ts`
- `src/lib/messaging/client/unread-count-controller.ts`
- `src/lib/messaging/client/unread-count.ts`
- `tests/browser/messaging-live-browser.test.ts`
- `tests/integration/messaging-realtime-unread.test.ts`
- `tests/messaging-unread-auth.test.ts`
- `tests/messaging-unread-count.test.ts`
- `tests/messaging-unread-provider.test.ts`
- `tests/messaging-unread-rate.test.ts`
- `tests/realtime-unread-notifications.test.ts`
- `docs/ts-rt-006-handover.md`

Modified:

- `README.md`
- `benchmarks/messaging.ts`
- `docs/messaging.md`
- `docs/realtime.md`
- `package.json`
- `realtime/src/auth/session-monitor.ts`
- `realtime/src/auth/store.ts`
- `realtime/src/connections/connection-manager.ts`
- `realtime/src/database.ts`
- `realtime/src/notifications/handlers.ts`
- `realtime/src/server.ts`
- `shared/realtime/events.ts`
- `shared/realtime/index.ts`
- `src/app/layout.tsx`
- `src/app/messages/messages-workspace.tsx`
- `src/components/navbar-auth-button.tsx`
- `src/lib/messaging/access-sql.ts`
- `src/lib/messaging/api.ts`
- `src/lib/messaging/client/api.ts`
- `src/lib/messaging/views.ts`
- `tests/browser/messaging-browser.test.ts`
- `tests/browser/realtime-browser.test.ts`
- `tests/integration/realtime-auth.test.ts`
- `tests/integration/realtime-notifications.test.ts`
- `tests/realtime-connections-helpers.ts`
- `tests/realtime-messaging-events.test.ts`
- `tests/realtime-provider.test.ts`
- `tsconfig.messaging.json`
