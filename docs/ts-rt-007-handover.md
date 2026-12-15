# TS-RT-007 handover: live conversation updates

The existing Messages workspace now receives new conversations/replies, previews, ordering and personal read/archive changes across authenticated tabs and devices without manual refresh. PostgreSQL remains authoritative; Socket.IO carries transient typed identifiers, followed by current authorized HTTP reads. These are local changes; no commit, push, deployment, normal database reset or live Railway change was performed.

## Complete flow and authorization

1. The existing authenticated repository stores a new conversation/reply, read advancement or personal archive change and publishes the corresponding minimal database event in that same transaction. Rollback emits nothing; idempotent/no-change operations do not create another logical event.
2. The existing dedicated PostgreSQL listener and bounded dispatcher validate the exact envelope and select an allowlisted handler.
3. A bounded set-based lookup matches the persisted message/conversation or current member/read state, applies the shared current direct/supervised access policy and resolves protected identities to current Better Auth application user IDs. It neither reads bodies/subjects nor queries once per socket.
4. The existing authenticated user rooms receive typed change signals. A new message reaches currently authorized members, including the sender's other sessions. Incoming unread invalidation excludes the sender. Read cursors and archive changes go only to their owner's user room.
5. `useMessagingRealtime()` uses the existing provider/hooks and coalesces summary/incremental-history reads. The authenticated HTTP API rechecks current permissions before returning any display data. Unknown, obsolete or forged events cannot grant access.
6. The workspace merges persisted message UUIDs, applies exact bigint sequence ordering and updates only matching inbox rows. The existing count provider independently refetches PostgreSQL totals. No browser arithmetic invents a count.

Eligible guardians remain included from conversation creation. Revoked supervision, membership/account restrictions, blocks and session changes retain the existing policy and clear denied private history/drafts. An unrelated guardian receives neither the conversation's live event nor its summary/history. No role or browser-supplied ID constructs a trusted actor.

## Event and HTTP contracts

| Browser event | Exact payload | Audience |
| --- | --- | --- |
| `message:unread-count-changed` | `{version:1}` | Eligible incoming recipients or the affected personal-state owner |
| `message:created` | `{version:1,conversationId,messageId,sequence}` | Current authorized members, including sender sessions |
| `conversation:read-position-changed` | `{version:1,conversationId,sequence}` | Reader's own sessions |
| `conversation:changed` | `{version:1,conversationId}` | Archive owner's sessions; null conversation for bounded access/recovery reconciliation |

IDs are UUIDs. Public sequences are exact positive signed-int64 strings. The three new conversation/message event validators reject extra keys, unsupported versions and malformed values. The earlier unread producer emits the fixed `{version:1}` literal and its consumer checks the version. No event includes a body, subject, name/email, unread count, credential, arbitrary room or another participant's read position.

Internal database events remain separate: `session.revoked`, `user.access_changed`, `message.created`, `message.read` and the new `conversation.archive_changed` (`conversationId,userId`). Their versioned envelope includes the existing event ID and timestamp; it is never forwarded to browsers. Archive publication occurs in application transactions and needs no new migration.

The new `GET /api/messaging/conversations/[id]/summary` returns `{conversation,matchesSearch,latestSequence}` with current access, own read/archive metadata, approved participants and preview. Search uses `X-Messaging-Search: encodeURIComponent(text)`, never a URL query or body search. Responses are no-store and foreign/denied conversations use generic errors. Existing `messages?afterSequence=...` retrieves chronological incremental pages; UUID idempotency, CSRF/origin, expected identity, rate limits and private error handling remain intact.

## Client ordering, reading and multiple devices

HTTP send acknowledgements and socket-triggered history may arrive in either order. Both merge by persisted message UUID, sorted by exact sequence; identical body text with distinct UUIDs remains two messages. An event sequence is a high-water signal, while the loaded boundary advances only through contiguous returned history. Out-of-order/duplicate events do not insert an untrusted body, regress state or skip a missing range.

Only selected history is fetched; other conversations reconcile authorized summaries. Current PostgreSQL search/folder membership decides insertion/removal. Sorting preserves database timestamp precision and the UUID tie-break. Old in-flight lists cannot restore a row already removed by a newer personal read/archive summary; inverse restoration remains possible when genuinely newer state authorizes it. Selection, URL, filters, composer, draft, focus and caret remain independent from these updates.

Reading in one device updates its other sessions without exposing a receipt to other members. A newly zero Unread row disappears while its selected history and draft remain usable; mobile Back reveals the updated list. Personal archive changes affect the owner alone. A genuinely new message atomically restores participant archives and subsequent summaries reflect the current flag, including after delayed signals.

Near-bottom readers follow new replies. Older readers retain the visible message **body** and pixel offset, including when prepending earlier history relocates a date divider. The explicit New messages button fetches/reaches the latest tail and moves keyboard context into history when the button disappears. Incoming updates never focus controls. Only an explicit send in this tab uses the local-send scroll signal; an own message from another device preserves an older viewport.

Read advancement still requires a visible selected history and contiguous displayed incoming progress. Fetching, offscreen arrival or modal-hidden/inert history alone does not read a message. Loaded unread gaps retain the existing first-unread navigation. Drafts are memory-only, survive conversation switching and clear on successful send, route departure, identity/session loss or access denial, including hidden cached route DOM.

## Bounds, recovery and performance

The workspace coordinator debounces 150 ms with a 750 ms maximum wait and one-second minimum cycle spacing. It serializes at most eight summaries/cycle, prioritizes the selected conversation, retains a dirty follow-up and collapses more than 100 queued conversation IDs into controlled workspace reconciliation. Summary/list snapshot races get bounded retry. Transient failures have finite retries, cancellation and Retry-After handling.

History work is at most three 50-message pages/cycle. Following-latest readers get bounded continuation while committed work remains; protected older/unread windows defer to New messages rather than dropping an unseen gap. Active history is bounded to 300 messages, and scope changes cancel owned requests, timers, observers and listeners. The feature adds no socket or continuous polling.

Service reconnect/online recovery reconcile current inbox/selected history. PostgreSQL listener-only recovery performs authoritative session reconciliation then sends bounded generic invalidations, including when sockets remained established. HTTP messaging and local read/count refresh continue during transport outage. This is basic current-state recovery; durable replay, outbox/checkpoints and broader missed-business-state synchronization remain TS-RT-008.

The guarded messaging benchmark passed 1,000 members, 10,000 conversations and 100,000 messages. New rich message lookup SQL executed in 0.403 ms and current-read lookup in 0.340 ms. Complete UI projections measured 21.26/21.18/19.98 ms and filtered search 21.06 ms. Intended indexes were used without executed full message/membership scans; the tiny guardian table used a sequential scan. These measurements describe an isolated local synthetic fixture, not production capacity.

The historical/current realtime synthetic benchmark passed all 30 samples (1k/2k/4k/8k/20k, three runs each). Current 20k medians included registration 44.50 ms, bulk removal 37.04 ms, expiry renewal 29.17 ms, simultaneous expiry 73.44 ms and database-failure disconnection 5.62 ms. Residual tracked connections/expiry entries/listeners/timers were zero. Artifacts remain ignored under `dist/realtime-benchmark/` and `dist/messaging-benchmark/`.

The final live run passed with these observed local samples. First display means a newly rendered message intersects the history viewport; complete means every committed burst UUID is rendered in sequence. Completion is sampled after both conditions, so one-frame batches can have nearly identical first/all observations. These are measurements, not timing assertions or production throughput guarantees.

| Synthetic case | First visible / complete | History GETs | Summary GETs | Full-list GETs | Unread GETs |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10 messages, selected thread | 494.313 / 494.318 ms | 1 | 1 | 0 | 1 |
| 25 messages, selected thread | 939.793 / 939.798 ms | 1 | 1 | 0 | 1 |
| Nine messages across three unselected threads | Complete previews in 1,062.366 ms | 0 | 3 | 0 | Not separately sampled |

Rendered duplicates were zero, persisted sequence/UUID order matched and each active page retained exactly one authenticated socket. Counts stayed single-flight. The metadata-only artifact is `dist/messaging-live-browser/performance.json`; it contains no member IDs, message bodies, subjects, cookies or ticket data.

All 23 fictional screenshot layouts were visually reviewed: five live conversation widths (360/390/768/1024/1440), older-history/New messages at 390 and desktop, one supervised guardian desktop, and 15 zero/positive/99+ navbar captures. Controls and composer remain visible, selected draft text/focus remains clear, long text wraps, and the brand/layout is retained. Captures are ignored local artifacts under `dist/messaging-live-browser/screenshots/`, including `conversation-live-390.png`, `older-history-new-messages-390.png` and `supervised-live-guardian-desktop.png`.

Representative captures: [mobile conversation](../dist/messaging-live-browser/screenshots/conversation-live-360.png), [desktop conversation](../dist/messaging-live-browser/screenshots/conversation-live-1440.png), [mobile New messages and preserved draft](../dist/messaging-live-browser/screenshots/older-history-new-messages-390.png), [supervised guardian conversation](../dist/messaging-live-browser/screenshots/supervised-live-guardian-desktop.png).

## Privileges, deployment and local verification

No additional database privilege, migration, dependency, environment variable, hosted service or Railway change is required for TS-RT-007. Existing migrations through 009 and the narrow [column-level realtime grants](realtime.md#database-permissions) remain prerequisites. Realtime still cannot read message bodies, conversation subjects, names/emails, auth tokens or `archivedAt`, and has no messaging write privilege. HTTP supplies the current authorized archive flag. Existing web/realtime URLs, trusted origins, single-use ticket flow, one replica and bounded pools remain unchanged.

Preserve normal `.env`/databases. Use the [guarded fictional local accounts](messaging.md#explicit-local-demonstration-accounts), apply pending migrations with the existing runner and start `npm run dev:all`. Sign Alex into one profile and Rowan into another:

1. Alex starts a tuition conversation; Rowan's inbox receives the new row automatically.
2. Rowan selects it and replies; Alex sees the saved reply, preview and ordering without refreshing. Reply back to check both directions.
3. Keep a multiline draft with selected text while the other profile sends. Check draft, focus/caret and selected URL remain unchanged.
4. Scroll older before another reply; verify the stable message body/offset and keyboard New messages action. In a normal interactive browser, place the tab in the background and verify its hidden history does not read the new reply until shown.
5. Open another Alex session, read/archive there and check personal Unread/archive synchronization. Rowan's personal archive remains independent. A new reply restores Alex's archive.
6. Stop/restart realtime and verify current inbox/history catch up. HTTP send/manual refresh continue during outage. Jamie/Taylor can inspect supervised history; Casey cannot.

Browser suites reserve localhost:3000 and 127.0.0.1:3001 and run sequentially. Build with `NEXT_PUBLIC_REALTIME_URL=http://127.0.0.1:3001`; set `MESSAGING_BROWSER_WEB_URL`, `MESSAGING_BROWSER_REALTIME_URL` and the explicit guarded `MESSAGING_TEST_DATABASE_URL` privately. Then run `messaging:test:browser`, `messaging:test:live` and the separate `realtime:test:browser` with its guarded realtime test database. Each suite owns a random schema and its actual processes, and cleans them afterward. No production DB fallback, auth bypass, stored password, trace, cookie or private response-body artifact is used.

## Actual validation

| Check | Result |
| --- | --- |
| `npm ci` | PASS, 702 packages; existing peer warnings |
| `npm run lint` | PASS |
| `npm test` | PASS, 590/590 |
| `npm run messaging:typecheck` / `messaging:test` | PASS / 192/192 |
| `npm run realtime:typecheck` / `realtime:client:typecheck` | PASS / PASS |
| `npm run realtime:test` / `realtime:build` | PASS, 363/363 / PASS |
| `npm run build` | PASS, final production build including app TypeScript |
| `messaging:test:db` / `realtime:test:db` | PASS, 96/96 / 30/30 |
| `messaging:benchmark` / `realtime:benchmark` | PASS / PASS, both modes and all 30 samples |
| HTTP-only messaging browser | PASS, 20/20 on final build, 63 seconds |
| Combined live messaging browser | PASS, 27/27 on final harness/build, 71 seconds |
| Existing realtime browser regression | PASS, 15/15, 20 seconds; strict one-ticket polling fallback preserved |

The real PostgreSQL suites include current participant resolution, transaction commit/rollback/idempotency, private own read/archive publication, exact minimal events, generic unauthorized summary responses, same SQL permission policy and narrow-role sensitive-read denials. CPU/component tests cover stale/duplicate/out-of-order signals, initial/held history/send/list races, bounded continuation/coalescing/retries, scope cleanup, draft/caret retention, archive tombstones/restoration and visibility/date-divider scroll guards. Existing fixture order assertions now use the authoritative timestamp/UUID ordering rather than random UUID insertion order.

Headless Edge reports all tabs visible even after actual tab activation, minimization and background-target attempts. The automated real-browser hidden-reading case therefore uses the actual modal's hidden/inert subtree; document-visibility unit coverage and the interactive background-tab check above complement it. This limitation is explicit and no visibility getter is overridden.

Final browser processes exited. Both disposable test databases were verified to have zero fixture schemas, other connections and public application tables. The task-owned PostGIS container was stopped and automatically removed; ports 3000, 3001 and 64643 have no listeners. No normal database or `.env` was changed.

## File inventory

Created:

- `shared/realtime/messaging-events.ts`
- `src/app/api/messaging/conversations/[conversationId]/summary/route.ts`
- `src/hooks/messaging/use-messaging-realtime.ts`
- `src/lib/messaging/client/history-viewport.ts`
- `src/lib/messaging/client/live-state.ts`
- `src/lib/messaging/client/messaging-realtime-controller.ts`
- `tests/integration/messaging-live-state.test.ts`
- `tests/messaging-history-live.test.ts`
- `tests/messaging-live-client.test.ts`
- `tests/messaging-realtime-controller.test.ts`
- `tests/realtime-messaging-sync.test.ts`
- `docs/ts-rt-007-handover.md`

Modified:

- `README.md`
- `docs/messaging.md`
- `docs/realtime.md`
- `realtime/src/notifications/dispatcher.ts`
- `realtime/src/notifications/handlers.ts`
- `realtime/src/notifications/messaging-store.ts`
- `shared/messaging.ts`
- `shared/realtime/database-event-types.ts`
- `shared/realtime/database-events.ts`
- `shared/realtime/events.ts`
- `shared/realtime/index.ts`
- `src/app/messages/messages-workspace.tsx`
- `src/components/messaging/conversation-list.tsx`
- `src/components/messaging/message-history.tsx`
- `src/hooks/messaging/use-conversation.ts`
- `src/hooks/messaging/use-conversations.ts`
- `src/lib/messaging/api.ts`
- `src/lib/messaging/participants.ts`
- `src/lib/messaging/repository.ts`
- `src/lib/messaging/views.ts`
- `src/lib/messaging/client/api.ts`
- `tests/browser/messaging-browser.test.ts`
- `tests/browser/messaging-live-browser.test.ts`
- `tests/messaging-api-guards.test.ts`
- `tests/messaging-unread-client.test.ts`
- `tests/realtime-unread-notifications.test.ts`

## Remaining scope

TS-RT-008 can build on stable minimal contracts, authoritative summary/incremental APIs and scoped bounded reconciliation. This ticket introduces no durable event backlog or delivery guarantee. Presence, typing, public receipts, attachments/editing/deletion, external notifications, group/lesson chat, Redis/adapters and additional replicas remain outside scope. No safeguarding or authentication-provider policy changed. Production latency/capacity and real mobile hardware were not measured.

The implemented and validated messaging boundaries are ready for TS-RT-008.
