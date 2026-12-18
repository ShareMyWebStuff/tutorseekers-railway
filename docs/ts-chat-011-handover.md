# TS-CHAT-011 — Live group typing indicators

Baseline: `2206510f5fad3988e795aa0008c59c2c2e57c051`. Branch: `feature/ts-chat-011-live-group-typing-indicators`. The implementation is delivered through a pull request against main; merging is explicitly outside this ticket. Final commit, PR URL and terminal GitHub Actions status are recorded in the delivery report/PR rather than a self-referencing commit hash in this file.

The [TS-CHAT-011A corrective handover](ts-chat-011a-handover.md) supersedes this ticket's original projection algorithm, combined-participant expiry calculation and private-browser verification limitation. The measurements below remain historical evidence for TS-CHAT-011; fresh corrective measurements and complete-suite results are recorded separately.

## Purpose and user experience

Eligible room readers can see authorised composing activity immediately above the existing composer. One/two/three participants use grammatical name lists; four or more use two names and the authorised remainder. At most three approved labels appear, ordered stably. Duplicate labels remain distinct accounts without exposing identifiers; long/Unicode/contact-like/unusable labels follow the existing bounded room projection and `Room member` fallback. An account never sees itself, including its other devices.

One compact 24px line reserves space; the timeline does not jump when text appears. Secondary theme text and existing three-dot styles preserve TutorSeekers colours and reduced-motion behavior. Decorative dots/visual text are hidden from assistive technology; a separate coalesced polite announcement reports meaningful wording after 250ms, at most once per second. Equal refresh wording does not rerender or reannounce. No focus, selection or reading-anchor owner is replaced.

Only genuine content changes initiate activity: keyboard/mobile/accessibility edits, paste, replacement and final IME composition. Focus, cursor/navigation keys, restored drafts, received messages, reconnection and application-driven restoration do not. Starting a send or retry stops activity first; failed/unknown sends retain the existing exact draft/reminder/idempotency behavior. Another real edit is required to resume.

## Consent and migration

Migration `027_chat_room_typing_privacy.sql` adds `account_presence_preference."shareRoomTyping" BOOLEAN NOT NULL DEFAULT FALSE`. Existing room-visibility choices are unchanged and do not constitute typing consent. Missing preference records, new/existing accounts, old API responses and unavailable/unconfirmed states remain opted out. No historical activity is backfilled.

Account Privacy V4 adds one field and keeps exact V1–V3 read/update contracts. Optimistic version/CAS behavior is shared across independent preferences. The complete existing ownership/delete guard and receipt/email generation logic are retained; removing only the new typing clauses from migration 027 and normalizing line endings reproduces migration 026's guard exactly. Only a real durable privacy change reuses minimal `presence.preference_changed`; no typing event enters PostgreSQL.

The new “Show when I’m typing in chat rooms” setting explains the approved label and dependency on room-presence sharing. Both consents are mandatory for publication. Turning off typing preserves presence. Turning off presence immediately prevents typing even if stored typing consent is true. An eligible non-sharing reader can receive others' permitted activity. Private presence, receipt, browser-notification and email preferences remain independent.

## Transport, authority and safeguarding

The existing authenticated per-tab Socket.IO connection and current room subscription carry all traffic. No extra socket/subscription, HTTP endpoint, browser polling, roster request, message-history refresh, occupancy renewal, unread/read transition or notification is caused by typing.

Client events `chat:room:typing-start` and `chat:room:typing-stop` contain exactly `{version:1,roomId,subscriptionId}`. The server derives identity, role, session, admission fence and visibility. Start acknowledgements are `{ok:true}`, a bounded `RATE_LIMITED` retry deadline, or strict invalid/unavailable responses. Unexpected properties, malformed/oversized fields, obsolete scope and unconfirmed authority are rejected.

Server `chat:room:typing-changed` contains exactly `{version:1,roomId,subscriptionId,revision,displayNames,additionalCount,canPublish,validUntil}`. `canPublish` confirms only the requesting account's own current posting/consent state. Labels and counts are computed after current read authority, bilateral blocks and self filtering. No account/session/socket/membership identifier, profile detail, draft/body, last-seen time or hidden total is disclosed. Viewer revisions/deadlines are local to permitted changes; hidden activity cannot advance them or invalidate occupancy pages.

The existing bounded bulk room-authority lookup adds only explicit typing consent and the result of canonical `canSendRoomMessage`. It continues to select current local candidates, not enumerate durable membership or read message bodies. Current authentication/session, adult messaging eligibility, tutor verification, owner eligibility, room lifecycle, membership/admission/restrictions, visible authorised subscription and both consents govern publication. Reading alone never grants posting. Ordinary members in owner-only rooms may receive authorised activity without publishing. Locked rooms deny publication to everyone. Draft, archived, suspended and expired rooms expose no live typing. Administrative/guardian/owner/moderator status cannot bypass these checks.

Typing uses that exact-view bulk grant's45s freshness bound and existing fixed30s renewal. A separately queued30s message-hint lease must not clip a valid eight-second typing fact. Routine metadata replacement resolves the latest identical source while retaining its original generation/current closure; it does not create a new activity, change its order, extend its genuine-edit expiry or trigger SQL. Fresh shorter session/room/bulk bounds clip the fact and reindex its heap deadline downward. Invalidated, hidden, disconnected and unavailable sources are removed and cannot be inherited by replacement views.

The typing manager observes existing occupancy authority snapshots without causing a query. Message policy refresh, fixed occupancy renewal and security/preference invalidation retain their existing ownership. Exact-view authority and invalidation epochs fence late snapshot results. Block/unblock, consent/session/account/membership changes and service failure remove affected activity; returning authority never restores it without a new edit.

## Source lifecycle, timing and limits

Contributions are scoped to account/session/socket/room/subscription/admission/visibility and aggregated by distinct account. One device stopping does not remove another legitimate source. Confirmed disconnect has no occupancy grace. Source disposal removes only its own generation.

Shared timings remain: browser refresh3s during continued edits; local inactivity4s; server expiry8s; client safety expiry at most10s, shortened by current server authority. Missed stop packets therefore expire. A shared40ms dirty-room coalescer and indexed expiry queue use at most two timers globally. There is no participant interval, stale heap entry or unbounded event queue.

Positive traffic has a four-start source burst refilling one token per 2s, a twelve-start account burst refilling one per 500ms, and a2s minimum while already active. Normal rapid stop/restart fits the burst; repeated abusive cycles remain bounded. Stops bypass positive limits and repeated stops do no fanout. Packet source resolution is O(1). Existing global source capacity20,000, bulk candidate limit2,000 and distinct-account limit1,000 bound room work; persistent membership is not scanned.

The browser controller owns only local activity, incoming expiry, coalesced announcements and the current scope. Source-bound provider listeners reject old account/connection callbacks. A valid own-permission confirmation can arrive while foreground HTTP authority is checking: only that boolean, revision and a maximum 10s/server deadline are retained until the same validated source becomes readable. Peer names/activity are never buffered or replayed. Hidden, suspended, temporary/unavailable, invalidated, changed-source and expired contexts discard it. Readiness alone publishes nothing. This closes a reproduced HTTP/socket ordering race without new visibility packets or lease changes.

## Corrections found during validation

Deterministic review reproduced hidden typing opportunistically extending a visible projection after independent permission renewal, expired empty-grant recovery, and a legitimate rapid stop/new-edit being throttled as an active refresh. Viewer-visible deadlines are now pinned to permitted projection changes; exact unavailable views receive ordered fresh confirmation; new-start burst admission is separate from active-refresh spacing. Integrated tests retain the full hidden frame/event equality assertions, expiry boundaries and independent visibility/participant budgets.

Real browser testing also reproduced the client HTTP/socket readiness ordering race described above. It has explicit positive/negative scope, epoch, TTL, hidden/auth/invalidation and newer-opt-out regressions. Existing R11 navigation, R12 metadata privacy, R13 fixed renewal, R14 independent visibility recovery and R15 bounded shutdown assertions remain intact.

The third initial repeated workload exposed the duplicate30s clipping defect at50 accounts:22 continuously refreshed sources disappeared, leaving27 rather than49 peers. A controlled actual-room-manager clock replay reproduced27 with the old compiled build and49 with the correction, using the same75 individual-policy and three bulk lookup callbacks. These are deterministic injected lookup counts, not a PostgreSQL proxy benchmark. The regression then proves raw eight-second expiry and zero additional lookups. A new complete three-run browser sequence follows the correction; earlier passes are not substituted for it.

Existing privacy fixtures that negotiated the previous UI protocol were updated to V4/four controls while preserving their independence assertions. A PostgreSQL test's formerly unsupported V4 example now uses unknown V5; V1–V3 remain exact. No test assertions, required scenarios or checks were removed. Earlier development failures and corrected results are listed in the ledger, not silently counted as passes. Corrupted pre-existing ignored Next development type cache files were backed up and regenerated from installed Next output; the user's development process was preserved.

## Reproduction and deployment

Use Node 24, the locked dependencies and an explicitly disposable loopback PostgreSQL 17/PostGIS database. Existing guarded `CHAT_TEST_DATABASE_URL`, `MESSAGING_TEST_DATABASE_URL`, `REALTIME_TEST_DATABASE_URL`, `CHAT_LIVE_BROWSER_WEB_URL`, `CHAT_LIVE_BROWSER_REALTIME_URL` and screenshot variables are reused. No normal `DATABASE_URL` or Railway fallback is permitted by the integration fixtures. `npm run chat:test:typing` creates fictional authenticated accounts, a nonce-owned schema, a restricted realtime principal and real application/browser instances; it removes those resources even after failure.

Deploy migration027 and narrow grants before updated realtime and web binaries. Existing restricted realtime principals require only the added `SELECT("shareRoomTyping")` permission alongside current grants; readiness fails safely when it is missing. A column-restricted web writer additionally needs SELECT/INSERT/UPDATE on that column. The exact SQL is in [the realtime guide](realtime.md#live-room-typing-ts-chat-011). No production migration, database operation, secret/configuration change or Railway deployment was performed for validation.

Keep one realtime replica. Authority invalidations distribute policy changes, not ephemeral typing across independent service instances. No Redis/broker/service/dependency is introduced. Restart discards activity; reconnect requires a new genuine edit. Roll back compatible binaries without dropping the additive preference or resetting consent/generations. Future distributed presence/typing and production capacity measurements require separate work; unread counts, receipts, reactions, attachments and later tickets remain out of scope.

## Measured validation and limits

All results below were actually executed for this ticket. Node24.10.0, Windows10.0.19045/x64, XeonW-2135 (12 logical CPUs), Chromium159.0.4402.55 and one owned PostgreSQL17/PostGIS3.7 container were used. PostgreSQL was limited to2CPUs/512MiB. No production resource, real member data or external notification provider was used. Test counts overlap focused runs; repeated browser passes are repetitions, not extra unique coverage. Non-test counts are not applicable rather than skipped.

| Command | Passed | Failed | Skipped | Exit | Wall time | Evidence |
|---|---:|---:|---:|---:|---|---|
| `npm test -- --test-concurrency=2` | 2139 | 0 | 0 | 0 | 80.252s | Fresh local execution |
| `npm run chat:test:db` | 347 | 0 | 0 | 0 | 121.002s | Fresh local execution |
| `npm run realtime:test:db` | 98 | 0 | 0 | 0 | 40.229s | Fresh local execution |
| `npm run messaging:test:db` | 269 | 0 | 0 | 0 | 221.068s | Fresh local execution |
| `npm run build` | — | — | — | 0 | 19.053s | Fresh local execution |
| `npm run lint` | — | — | — | 0 | 39.021s | Fresh local execution |
| `npm run lint -- tests/browser/chat-typing-browser.test.ts tests/browser/chat-typing-browser-performance.ts tests/browser/messaging-browser-fixture.ts tests/browser/chat-live-browser-fixture.ts tests/integration/messaging-receipts.test.ts` | — | — | — | 0 | 5.481s | Fresh local execution |
| `npm run messaging:typecheck` | — | — | — | 0 | 14.614s | Fresh local execution |
| `npm run chat:typecheck` | — | — | — | 0 | 34.213s | Fresh local execution |
| `npm run realtime:typecheck` | — | — | — | 0 | 8.542s | Fresh local execution |
| `npm run realtime:client:typecheck` | — | — | — | 0 | 8.421s | Fresh local execution |
| `npm run realtime:build` | — | — | — | 0 | 6.725s | Fresh local execution |
| `npm run perf:typecheck` | — | — | — | 0 | 5.997s | Fresh local execution |
| `node --import tsx --test tests/realtime-room-typing.test.ts tests/realtime-room-typing-authority.test.ts tests/realtime-room-occupancy.test.ts tests/realtime-room-occupancy-privacy.test.ts tests/realtime-room-visibility.test.ts tests/realtime-room-messaging.test.ts` | 127 | 0 | 0 | 0 | 3.174s | Fresh local execution |
| `npm exec -- eslint realtime/src/messaging/room-typing.ts realtime/src/messaging/room-manager.ts tests/realtime-room-typing.test.ts tests/realtime-room-typing-authority.test.ts` | — | — | — | 0 | 5.655s | Fresh local execution |
| `npm run lint -- tests/browser/chat-typing-browser.test.ts tests/browser/chat-typing-browser-performance.ts` | — | — | — | 0 | 4.680s | Fresh local execution |
| `npm run chat:test:live` | 12 | 0 | 0 | 0 | 65.883s | Fresh local execution |
| `npm run chat:test:occupancy` | 8 | 0 | 0 | 0 | 52.654s | Fresh local execution |
| `node --import tsx --test --test-reporter=tap --test-name-pattern=^H: tests/browser/messaging-typing-browser.test.ts` | 1 | 0 | 0 | 0 | 33.687s | Fresh local execution |
| `npm run messaging:test:typing` | 18 | 1 | 0 | 1 | 530.923s | Original full command: H failed in login lifecycle setup, before typing assertions; see corrected focused H above |

The private browser suite verified18 unchanged cases in its full execution and the remaining H block/closure/restriction case in one corrected focused execution. The obsolete document-lifecycle wait was replaced by the same20s destination bound plus trusted seeded-session, visible authenticated-interface and Dashboard-heading checks. The original failure is retained; no whole-suite rerun or automatic test retry is claimed. Filtering H executed one case, with zero skipped tests reported by Node.

### Three consecutive fresh group browser executions

Each run uses a new schema, authenticated browser/session set and realtime instances with the frozen production build. Each includes all10 functional scenarios, all four cohorts, real durable message delivery, revocation, complete fixture teardown and natural process exit. There is no test-level retry. Earlier unsuccessful development runs remain separately recorded below.

| Run / command | Passed | Failed | Skipped | Exit | Wall time | Restart / final realtime shutdown |
|---|---:|---:|---:|---:|---|---|
| 1: `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 109.937s | 8.19ms / 8.18ms |
| 2: `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 108.895s | 7.68ms / 3.83ms |
| 3: `npm run chat:test:typing` | 11 | 0 | 0 | 0 | 106.159s | 7.24ms / 5.62ms |

### Controlled cohorts

Three rendering browser contexts are supplemented with0/7/22/47 actual authenticated Socket.IO peers. Each room retains50 durable members. This is not50 rendering browsers or a production capacity test. Genuine browser edits follow a500ms work cadence, while publication follows the normal3s refresh; the50-account cohort spans a real fixed occupancy renewal. Initial/final authorised counts are asserted; continuous per-instant population sampling is not claimed.

| Run | Accounts | Simultaneous typists | Incoming | Accepted | Rejected | Outgoing | Coalesced | Workload ms | Heap / RSS delta bytes | Normal occupancy / room policy queries |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 1 | 3 | 3 | 12 | 12 | 0 | 12 | 8 | 9235.73 | -45764552 / -7589888 | 0 / 0 |
| 1 | 10 | 10 | 52 | 41 | 11 | 40 | 37 | 9370.65 | -33587088 / -116576256 | 0 / 0 |
| 1 | 25 | 25 | 112 | 101 | 11 | 100 | 122 | 9322.66 | 2541312 / 2621440 | 1 / 0 |
| 1 | 50 | 50 | 362 | 351 | 11 | 400 | 393 | 19102.14 | 11863856 / 18382848 | 1 / 0 |
| 2 | 3 | 3 | 12 | 12 | 0 | 12 | 8 | 9194.51 | -35137504 / -69406720 | 0 / 0 |
| 2 | 10 | 10 | 52 | 41 | 11 | 40 | 37 | 9299.78 | 2184144 / 3166208 | 0 / 0 |
| 2 | 25 | 25 | 112 | 101 | 11 | 100 | 122 | 9320.35 | 5816776 / 2088960 | 1 / 0 |
| 2 | 50 | 50 | 362 | 350 | 12 | 350 | 393 | 17942.83 | -1953296 / 10620928 | 1 / 0 |
| 3 | 3 | 3 | 12 | 12 | 0 | 12 | 8 | 9237.59 | -26719688 / -62943232 | 0 / 0 |
| 3 | 10 | 10 | 52 | 41 | 11 | 40 | 37 | 9275.49 | 2251152 / 3756032 | 0 / 0 |
| 3 | 25 | 25 | 112 | 101 | 11 | 100 | 97 | 9376.39 | 6323024 / 4284416 | 0 / 0 |
| 3 | 50 | 50 | 312 | 300 | 12 | 350 | 343 | 14894.68 | 1350144 / 9576448 | 1 / 0 |

Healthy typing-only windows assert zero history/participant requests, extra browser sockets, durable room/member/preference/message/audit changes (including row xmin), private message/read/recovery/notification changes, observed room PostgreSQL notifications and retained composing sources/expiry entries. Normal fixed authority queries are reported separately, not attributed to keystrokes. `typingDatabaseOperations` is an architectural diagnostic: the manager has no SQL dependency; it is not a query-proxy measurement. Fingerprints and the actual room-notification listener are independent observed evidence. Literal zero disclosure/duplicate/write fields are outcomes of retained assertions, not separate event counters. Privacy/block controls and real persisted delivery run outside the zero-write/read windows.

Memory deltas include the test runner and embedded realtime process, exclude browser/Next processes and include allocation/GC noise; no zero-byte-leak, capacity, sustained latency or throughput guarantee is made. The stronger ownership result is zero sources, views, accounts, room caches, indexed expiries, pending/active work and timers after final shutdown. All three service closes completed naturally with zero transports/sockets.

Final guarded cleanup passed for all three disposable databases: zero clients, fixture schemas and temporary roles; exactly the owned container/anonymous volume were removed, all reserved ports released, 5 original containers and the cached image preserved. No database operation occurred after removal.

### Development failures and retained evidence

| Command label | Command | Passed | Failed | Skipped | Exit | Wall time |
|---|---|---:|---:|---:|---:|---|
| development-browser-build-after-typegen | `npm run build` | — | — | — | 1 | 7.589s |
| development-browser-build | `npm run build` | — | — | — | 1 | 14.132s |
| final-browser-client-types | `npm run realtime:client:typecheck` | — | — | — | 2 | 9.951s |
| final-client-lint-recovery | `npm run lint -- src/components/chat-messages/room-typing-controller.ts src/components/chat-messages/use-room-typing.ts src/components/chat-messages/room-typing-indicator.tsx src/components/chat-messages/workspace.tsx src/components/realtime/realtime-bindings.tsx src/lib/realtime/client.ts src/lib/realtime/connection-controller.ts tests/chat-typing-client.test.ts tests/chat-typing-ui-react.test.ts tests/realtime-client-room-typing.test.ts` | — | — | — | 1 | 10.819s |
| final-messaging-postgres | `npm run messaging:test:db` | 268 | 1 | 0 | 1 | 271.582s |
| final-private-typing-browser | `npm run messaging:test:typing` | 18 | 1 | 0 | 1 | 530.923s |
| final-unit | `npm test -- --test-concurrency=2` | 2116 | 1 | 0 | 1 | 97.866s |
| initial-chat-types | `npm run chat:typecheck` | — | — | — | 2 | 12.072s |
| typing-browser-complete-review | `npm run chat:test:typing` | 5 | 2 | 0 | 1 | 75.416s |
| typing-browser-development | `npm run chat:test:typing` | 1 | 2 | 0 | 1 | 48.580s |
| typing-browser-final-1 | `npm run chat:test:typing` | 5 | 2 | 0 | 1 | 28.246s |
| typing-browser-final-a3 | `npm run chat:test:typing` | 9 | 1 | 0 | 1 | 113.754s |
| typing-browser-final-b2 | `npm run chat:test:typing` | 9 | 2 | 0 | 1 | 122.876s |
| typing-browser-review | `npm run chat:test:typing` | 8 | 2 | 0 | 1 | 122.994s |

These include initial test typing errors, malformed existing generated Next cache files, the rapid-restart/recovery defects, the reproduced normal-renewal clipping defect and browser fixture/control assumptions fixed before the final sequence. A harness variable shadow stopped one attempted run; it was fixed and typechecked. The original A-series third run failed with 27 rather than 49 peers at 50 accounts; its first two passes are not counted toward the final sequence. B2 completed the healthy workloads but hit a locator race while the revoked composer was being removed. The fixture now waits for confirmed unavailable UI and asserts physical removal of history/composer/typing DOM; control readiness uses one atomic DOM snapshot. All three C-series executions above follow those corrections. Original full-unit and messaging PostgreSQL failures were obsolete V3/UI or unknown-V4 fixtures; corrected complete unit and 269-test PostgreSQL commands passed. Agent-owned focused ledgers additionally retain the failing controlled readiness reproduction before its fix, 52/52 final client tests, 53 new server tests, 127 focused server regressions, five migration cases and exact commands; these overlap the complete suites above. No meaningful assertions were removed, timeouts raised, tests disabled, dependencies upgraded or production limits relaxed.

GitHub Actions runs after PR creation. Its exact final-head status and canonical run URL are recorded in the delivery report/PR. The workflow retains its complete existing verification and adds chat typechecking plus the027 privacy integration file.


## Files delivered

Created:

- `db/migrations/027_chat_room_typing_privacy.sql`
- `docs/ts-chat-011-handover.md`
- `realtime/src/messaging/room-typing.ts`
- `shared/realtime/room-typing-events.ts`
- `src/components/chat-messages/room-typing-controller.ts`
- `src/components/chat-messages/room-typing-indicator.tsx`
- `src/components/chat-messages/use-room-typing.ts`
- `tests/browser/chat-typing-browser-performance.ts`
- `tests/browser/chat-typing-browser.test.ts`
- `tests/chat-typing-client.test.ts`
- `tests/chat-typing-privacy.test.ts`
- `tests/chat-typing-ui-react.test.ts`
- `tests/integration/chat-typing-privacy.test.ts`
- `tests/integration/realtime-room-typing.test.ts`
- `tests/realtime-client-room-typing.test.ts`
- `tests/realtime-room-typing-authority.test.ts`
- `tests/realtime-room-typing.test.ts`

Modified:

- `.github/workflows/verify.yml`
- `README.md`
- `docs/chat-rooms.md`
- `docs/realtime.md`
- `package.json`
- `realtime/src/database.ts`
- `realtime/src/messaging/room-manager.ts`
- `realtime/src/messaging/room-occupancy.ts`
- `realtime/src/notifications/room-store.ts`
- `realtime/src/socket.ts`
- `shared/account-privacy.ts`
- `shared/realtime/events.ts`
- `shared/realtime/index.ts`
- `src/components/chat-messages/workspace.tsx`
- `src/components/presence/privacy-settings.tsx`
- `src/components/realtime/realtime-bindings.tsx`
- `src/lib/account-privacy/api.ts`
- `src/lib/account-privacy/repository.ts`
- `src/lib/presence/client/privacy-api.ts`
- `src/lib/realtime/client.ts`
- `src/lib/realtime/connection-controller.ts`
- `tests/browser/chat-live-browser-fixture.ts`
- `tests/browser/messaging-browser-fixture.ts`
- `tests/browser/messaging-presence-browser.test.ts`
- `tests/integration/messaging-receipts.test.ts`
- `tests/integration/realtime-room-occupancy.test.ts`
- `tests/messaging-presence-react.test.ts`
- `tests/messaging-receipt-react.test.ts`
- `tsconfig.chat.json`
