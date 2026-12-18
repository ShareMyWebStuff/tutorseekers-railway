# TS-CHAT-008 — Persistent group messaging and conversation workspace

Baseline: clean `main` at `d1f99991be04698473147ecc0aaa5eee00a948e3`, including the merged TS-CHAT-007 PR. Branch: `feature/ts-chat-008-persistent-group-messaging`. The user explicitly authorised merging this ticket into main after validation.

## Implementation and security

Joined members gain Open chat links and a dedicated `/chat-rooms/[roomId]/chat` workspace. Existing room information remains metadata only. The workspace provides chronological message bubbles, safe names/own-message styling, browser-local UK timestamps, scroll-preserving older history, incremental refresh, room information and an accessible multiline/IME-safe composer. Validated directory return criteria are preserved, including the successful-join action when its card disappears from Not joined results.

The existing PostgreSQL message table, canonical persistence/history functions, capacity-independent posting permissions, blocked-author filtering and membership history boundaries are reused. Narrow transaction helpers share those operations without opening nested transactions. HTTP never accepts an arbitrary sender, role, generation or read position. Opaque context/directional cursors bind the current account/session/room and original membership fence. Server-only safe projections omit protected identities, email, raw counters and read state; sender lookup is batched.

Production server rendering emits only an authorised shell and opaque credentials. Private room metadata and message bodies arrive through one initial protected GET and remain in clearable client memory. No body/draft is serialized into inline hydration data or persisted in local/session storage. Current authority is rechecked on each operation and event-driven revalidation; confirmed loss clears content/drafts and cancels obsolete work, while temporary failure masks/inerts retained safe state. Immediate room-specific cross-device invalidation remains TS-CHAT-009.

Initial history is the latest 50 permitted messages, maximum page 100. A bounded 200-message whole-block window retains opaque range checkpoints so evicted pages remain reachable. An independently fetched frontier prevents an acknowledged own 102 from skipping a peer's unfetched 101. Logical submission UUID/body/context are retained for lost-response retries; changed input creates a new submission and newer draft text survives a completed send. Blocking/unblocking changes a private visibility fingerprint and resets history safely, including peers without a private conversation. Read-only posting changes do not imply loss of otherwise permitted reading access.

## Database and files

Additive [migration 024](../db/migrations/024_chat_room_message_rate_limit.sql) adds one independent durable message rate table with PUBLIC privileges revoked. Default per-account/60-second budgets: 120 reads, 30 sends. No new message storage, identity model, ORM, service, read cursor mutation or notification pipeline is introduced. Applied migrations remain unchanged. Apply pending migrations on the intended local connection with `npm run db:migrate`.

Scoped inventory: 33 files covering the new chat route, two HTTP routes, four workspace components/controller/transport files, six message-domain modules, the canonical repository extraction, four directory membership/navigation components, migration 024, ten test/fixture files, two documentation files and the existing package/TypeScript script configuration. Dependencies, environment files, prior migrations, global authentication/navigation and private messaging sources are unchanged.

## Validation and review

| Command | Actual current-ticket result |
| --- | --- |
| `npm run chat:typecheck` | Pass, 14.45 s, final reviewed source |
| `npm run chat:test` | Pass, 534/534, 10.15 s, no skips/cancellations/TODOs |
| `npm run chat:test:db` | Pass, 324/324, 103.46 s |
| `npm run chat:test:messages` | Pass, 9/9 records covering A–H, 29.76 s, final production build |
| `npm run chat:test:membership` | Pass, 11/11, 45.27 s |
| `npm run lint` | Pass, zero errors; one existing `aria-invalid` warning in the unchanged tutor room form |
| `npm run build` | Pass, 11.35 s, final reviewed source |

Checks use one owned disposable loopback database, isolated fictional accounts/schemas and the existing real Better Auth/browser infrastructure. No normal development database reset, external notification or load test was used. Focused API tests pass 21/21 and focused message PostgreSQL tests pass 20/20. Independent review covered projection/authority, opaque context fences, transaction reuse, cursor continuity, visibility resets, stale asynchronous work, retry identity, SSR privacy and responsive UX. Review corrections include durable initial reload after a failed block-visibility reset, preventing an old idempotent acknowledgement from appearing below newer retained history, local-midnight date freshness and the 320px header/composer layout. Both recovery issues have deterministic controller regression coverage.

The first browser attempt exposed the real narrow layout issue and a fixture query that sorted a text-cast sequence alias; the query now explicitly orders its numeric source column and preserves exact 101/102/103 and complete ID-order assertions. The earlier focused PostgreSQL attempt found the same test-only alias problem, corrected without changing canonical history ordering. All failures and successful command records remain in ignored `dist/ts-chat-008` evidence, outside the committed deliverable.

Affected browser regressions also pass: directory 23/23 (98.95 s), membership 11/11 (45.27 s), invitations 10/10 (83.62 s). These runs retain existing consent, capacity, history-boundary, account-switch and zero-JavaScript-error assertions. Message journeys use three real fictional Better Auth accounts and exercise bilateral visibility pruning, original-ID lost-success retry, exact 100/101/102 continuity, whole-page scroll anchors, read-only history, revocation, a held old private response during actual account switching, IME and plain text. Widths 320/375/768/1440 pass; final `01-messages-desktop-1440.png` and `02-messages-mobile-375.png` screenshots in ignored `dist/ts-chat-008/screenshots/messages` were visually reviewed with no blocker. No read/notification state changes are observed in private messaging.

Guarded cleanup passed: zero remaining fixture schemas/clients, all reserved ports free, exactly the owned test container and anonymous volume removed, five original containers and the cached image preserved, no database operations after removal. The Git scope review excludes generated evidence, credentials and unrelated files; applied migrations 001–023 remain unchanged.

GitHub's pre-ticket [main verification](https://github.com/ShareMyWebStuff/tutorseekers-railway/actions/runs/50185347524) already fails one application unit test: `tests/realtime-provider.test.ts` renders the unchanged navbar without a pathname context and `pathname.startsWith` receives null. Its database/smoke job passes. This baseline is separate from the green chat checks above; final PR checks must be inspected and reported independently. The user requested a normal merge into main; no force push, deployment or feature-branch deletion is part of this ticket.

## Manual verification with three accounts

1. Apply pending migrations with `npm run db:migrate`, then run `npm run dev`. Use three separate browser profiles for an eligible adult tutor, adult student and parent/guardian. Existing fictional local-account instructions are in [tutor room management](tutor-room-management.md#database-and-local-fictional-accounts); eligibility is never granted merely by opening a room.
2. Publish/use the same public adult-audience room, have the student and parent explicitly join, and choose Open chat. Send from each account and use Refresh messages in the other profiles. Confirm shared chronological history, own-message styling and persistence after reload.
3. Load older messages and confirm the visible scroll anchor remains stable. Send multiline/emoji/plain HTML-looking text, use Enter and Shift+Enter, and confirm a failed submission retains its original retry and any newly typed draft. Test mobile widths and Jump to latest while reading older messages.
4. Change posting to owner-only or lock the room: ordinary members retain permitted history and lose sending controls. Remove/suspend access or switch accounts, then verify retained bodies/private information/drafts disappear. Leave/rejoin and confirm the new history boundary excludes prior/absent-period messages. Check the private Messages badge and notification state remain unchanged.

## TS-CHAT-009 integration and limitations

Refresh is explicitly HTTP based; successful sends trigger bounded reconciliation in the sending tab. Other members retrieve updates manually. Future room realtime events should trigger the same guarded incremental/authority operations rather than bypassing canonical permissions or advancing a frontier to a send acknowledgement. Retain original context fences, ID deduplication and full visible-message revalidation after policy changes.

No room presence, typing, unread badges, receipts, reactions, editing/deletion, replies/threads, uploads, group email/push, video or subscription features are included. Real-device keyboard and production-load certification are not claimed by desktop browser viewport tests. The reviewed HTTP workspace is ready for TS-CHAT-009 integration; final commit, PR, CI and merge identifiers are reported in the GitHub PR and delivery response.
