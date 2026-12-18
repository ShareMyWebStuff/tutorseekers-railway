# TS-CHAT-009 — Live group messaging using Socket.IO

Baseline: merged TS-CHAT-008 on clean main at `e5c1ddf4a62df3d2c24cc4d603e8e778a7305c8c`. Feature: `feature/ts-chat-009-live-group-messaging`. The user's current instruction explicitly authorises merging this ticket into main after validation.

## Architecture and authority

The existing authenticated per-tab Socket.IO connection and PostgreSQL listener are reused. The TS-CHAT-008 HTTP send transaction remains the only message persistence path. Migration 025 emits one content-free `chat.room.message_created` notification per inserted message after commit; rollback and idempotent replay emit none. Indexed service-local subscriptions identify relevant viewers without enumerating persistent room membership. Socket signals contain only version, room and subscription identifiers; bodies, sender details, private counters and credentials stay out of notifications.

Subscribe/unsubscribe payloads contain only UUID room/subscription identifiers, with strict allowlists and acknowledgement results. One view per socket, a token bucket, bounded queues, four concurrent shared-pool lookups, same-session tab deduplication, indexed expiry scheduling and a shared permission lease bound server work. Authorization uses current sessions, accounts, owner eligibility, membership and the canonical TypeScript read/send policy. The restricted loader selects configuration/identity/message-routing columns only, never bodies, room presentation or private read positions. Blocked-only activity does not advance that viewer's internal permitted-message watermark and produces no message-change hint. Block/identity access changes target local account subscriptions; existing profile/session/account invalidations are reused.

Database-managed `joinedAt` at its exact six-digit microsecond precision distinguishes a continuous admission from leave/rejoin. New opaque HTTP contexts/cursors include it with the existing history/restriction fences, allowing role-only generation changes to preserve reading while fresh canonical permissions disable posting. Legacy tokens retain exact-generation checks. Canonical mutation generations and guards remain unchanged. A verified continuous-admission context alone may replay a matching logical send from the bounded original-to-current generation range; the public canonical persistence API keeps its exact-generation rule. Empty-room leave/rejoin, restriction changes and account/session changes invalidate the original context.

## Browser lifecycle and recovery

Listeners attach before subscribe acknowledgement; every accepted subscription, reconnection and listener recovery triggers guarded incremental catch-up. A fixed 100ms coalescer, one in-flight operation and a dirty bit bound bursts without postponing the final refresh. HTTP ordering, stable-ID deduplication and fetched-frontier handling remain authoritative. Ordinary incoming messages preserve the mounted composer, draft, focus and scroll. At the bottom they scroll naturally; a full older-reading window remains anchored with Jump to latest rather than evicting its anchor. Policy signals conceal before revalidation/pruning, confirmed loss clears content/drafts and aborts stale work, and posting-only loss preserves permitted history. Socket outages leave safe manual HTTP retrieval and sending available. There is no browser polling or additional socket client.

## Database and local operation

Apply pending migrations using `npm run db:migrate` on the intended local connection. Migration 025 adds five invoker-only functions and five triggers on existing room/message/member/block/identity records; no new table, external infrastructure or background service is added. PUBLIC execute is revoked consistently with existing room functions. Restricted realtime and web role grant SQL is recorded in [the realtime guide](realtime.md). Existing migration 009 already signals profile changes even without a private conversation, so no duplicate profile trigger is installed.

For manual verification run `npm run dev:all` with the existing web/realtime origins configured consistently, then use separate eligible tutor, adult student and parent browser profiles. Explicitly join the same room and open chat in each profile. Send replies without refreshing, open a second tab, interrupt/recover realtime, block an ordinary peer, lock/unlock and revoke membership. Confirm chronological deduplication, preserved draft/focus/older scroll, read-only history and full protected-content clearing. The private Messages workspace remains a separate domain.

## Validation and measurements

Actual current-ticket results (no historical passes substituted):

| Command | Result |
| --- | --- |
| `npm run chat:typecheck` | Pass, final source |
| `npm run chat:test` | 546/546, 10.64 s native test duration |
| `npm run chat:test:db` | 333/333, 115.70 s |
| `npm run chat:test:messages` | 9/9, 29.28 s |
| `npm run chat:test:live` | 12/12 covering A–K, 39.40 s; no skips or JavaScript errors |
| `npm run realtime:typecheck` | Pass |
| `npm run realtime:client:typecheck` | Pass, final source |
| `npm run realtime:test` | 491/491, 10.39 s |
| `npm run realtime:test:db` | 76/76, 34.24 s |
| `npm run messaging:test:live` | All 54 required records covered: 18 unaffected records passed in the original command; corrected main journey 36/36 in a targeted equivalent, 239.10 s |
| `npm run lint` | Zero errors; existing unrelated tutor form `aria-invalid` warning retained |
| `npm run build` | Pass, final browser-timer build, 11.63 s |
| `npm run realtime:build` | Pass, final subscription manager |

Focused final real PostgreSQL/Socket.IO tests additionally pass after review changes. A successful full live-browser run was performed once after the fixes. The original private live command executed its fault/draft cases successfully but exposed a pre-existing mobile test assumption: Messages moved from the inline header to the accessible Radix account menu in TS-CHAT-004. The helper now verifies the real menu with unchanged exact totals, `99+`, geometry, focus and viewport assertions. Only the affected main journey is rerun; successful unrelated fault/draft cases are not repeated. No production database, notification provider or Railway deployment is used.

The controlled local run retained 50 persistent members throughout and measured three rendering browser contexts, adding real authenticated Socket.IO peers for larger connection counts. Four ordinary workload sends supplied two receiving observations each; the aggregate includes six earlier three-member observations, for 14 total. Observed submit-to-render p95/max was **342.36 ms**; maximum acknowledgement-to-render was **283.40 ms**, with no negative/clamped samples. Exact stable-ID/order assertions found no missing or duplicated messages.

| Active connections | Extra authenticated sockets beside 3 browsers | Maximum ordinary delivery (ms) | Room signals during 12-message burst | Incremental HTTP GETs across 3 browsers |
| --- | --- | --- | --- | --- |
| 3 | 0 | 303.83 | 15 | 3 |
| 10 | 7 | 292.69 | 79 | 3 |
| 25 | 22 | 291.11 | 102 | 3 |
| 50 | 47 | 340.48 | 124 | 3 |

Every 12-message burst emitted exactly 12 PostgreSQL notifications. Each browser had at most one incremental history request in flight. The realtime connection budget stayed at five: shared pool maximum four plus one listener, independently of member/socket count. The controlled workload removed all additional sockets and temporary room subscriptions while preserving the 50 durable memberships; fixture teardown then closes the three original browser connections. These small local results do not establish 50-browser or production capacity. Final screenshot `01-live-desktop-1440.png` was visually reviewed: readable connection status, contained history and visible focused composer. Ignored `dist/ts-chat-009/screenshots/live/live-measurements.json` retains the measurements; generated evidence is excluded from Git.

Focused senior review corrected continuous-admission role changes, late/dropped subscription acknowledgements, pending-source retention during socket churn, and owner revocation during initial lookup/adapter join. Deterministic tests cover those races. Real Chromium testing additionally found a browser-native timer receiver error missed by Node timers; the coalescer now invokes timers through `globalThis`, with a strict receiver regression. A test-only tsx named-function serialization error in the DOM observer was corrected without injecting globals or weakening assertions. Background-tab helpers respect the existing privacy conceal/revalidation fence. All final live assertions retain strict body-free payloads, cookie-free realtime transport, blocked-activity suppression, full protected-state clearing, order and deduplication.

Guarded final cleanup passed for all three disposable databases: zero remaining clients, fixture schemas or temporary roles. Exactly the owned container and anonymous volume were removed, all reserved ports released, five original containers and the cached image preserved. No local database operations were performed after removal. No generated evidence, credentials, environment changes or unrelated files belong in the commit. Applied migrations 001–024 and dependencies are unchanged. The existing disposable GitHub Actions PostgreSQL service now explicitly creates the named chat test database and supplies `CHAT_TEST_DATABASE_URL`, so the new realtime integration test retains its strict fixture guards in CI. CI also exposed a pre-existing private revocation-test race: presence preference work could emit after the database dispatcher became idle. Its barrier now waits for both managers before the existing socket ping drain, retaining every original zero-delivery assertion. Follow-up changes affect only CI/test setup and documentation. The final commit/PR, CI outcome and requested normal merge identifiers are recorded in the PR and delivery response.

## Scope and follow-up

No participant list, occupancy, typing, persistent unread, delivery/read receipt, reaction, thread, attachment, group notification or video feature is included. PostgreSQL signals are transient; current-view catch-up is implemented, while full durable offline/unread recovery remains TS-CHAT-012 and production load testing TS-CHAT-018. The unrelated existing null-pathname sign-out failure is corrected with a narrow nullable pathname fallback, verified by the existing realtime/provider regression. This shared lifecycle is exercised by the required private messaging live browser suite.
