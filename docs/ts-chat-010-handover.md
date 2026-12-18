# TS-CHAT-010 — Live room occupancy and participant lists

This ticket adds supplementary, privacy-aware occupancy to the existing room conversation workspace. Durable membership and capacity retain their existing meaning. An online count describes distinct eligible accounts currently viewing the room and choosing to share their presence, after filtering for the requesting viewer.

The feature branch is `feature/ts-chat-010-room-occupancy-and-participants`, based on merged TS-CHAT-009A commit `02fd7b2bbddebbe1a2ce67b2c2d5d32f71b9c64d`. Validation below describes this ticket's executed checks, rather than results inherited from earlier tickets.

**Corrective follow-up:** [TS-CHAT-010A](ts-chat-010a-handover.md) records subsequently reproduced metadata-expiry, renewal, visibility-admission and panel/shutdown defects and their corrections on this same branch/PR. Its exact-view pinned leases, fixed wall-clock renewal, dedicated positive-visibility acknowledgement/recovery and unaffected-authority retention supersede the corresponding original design descriptions below. This document preserves TS-CHAT-010's original implementation and validation history; those results are not claims that the later corrective checks passed.

## Architecture

The existing authenticated Socket.IO connection, room subscription and `subscriptionId` carry occupancy. There is no second socket, independent room subscription, HTTP participant endpoint, Redis service or browser polling loop. PostgreSQL remains authoritative for account/session eligibility, membership admission, restrictions, room lifecycle, ownership, blocks and consent. Live occupancy and participant projections exist only in realtime-process memory.

`realtime/src/messaging/room-manager.ts` retains ownership of the socket, room, user and session indexes. Its existing authorised view gains a visibility flag and small per-view revision stamp. `room-occupancy.ts` maintains shared room snapshots, a bounded pending-room map, and short-lived disconnect proofs containing no socket object. `notifications/room-store.ts:lookupOccupancy` obtains one read-only consistent snapshot for only the currently relevant local sessions and accounts. It does not enumerate every durable member or read message history.

Normal visibility/source changes reuse a current authorised snapshot where possible. New sessions and policy invalidations require a batched lookup. Existing room permission checks supply fixed lease renewal; ordinary unchanged message checks do not force another occupancy lookup. Occupancy updates never invoke message reconciliation or consume the HTTP message-read allowance. A count-only event is emitted when the viewer's authorised projection changes. Complete participant lists are not broadcast on every connection change.

The snapshot contains shared member metadata, session/admission grants and bilateral block relationships. Counts use distinct accounts, not socket-room size. Several tabs or devices contribute one account per room; removing one source does not remove another valid source. A user may occupy different rooms through separate eligible sources.

## Privacy, approved labels and authority

Room sharing is a separate opt-in setting under **Account → Privacy settings**: **Show when I’m online in chat rooms**. It defaults to disabled for existing rows, absent lazy preference rows and new accounts. Existing private-message presence and read-receipt choices remain independent.

The control previews the exact chat display label and explains that enabling it permits disclosure of that label and the room role to permitted room members while viewing the room. Merely having a Better Auth name does not enable disclosure. The shared `roomPresenceDisplayName` projection reads at most 1,000 Unicode code points, normalises NFC, removes control characters, collapses whitespace and limits the result to 100 code points. Empty/contact-like labels fall back to **Room member**. The server selects the bounded name input only for a saved room opt-in, applies the same helper, and emits it only for a currently eligible live occupant. Emails, session/socket identifiers, internal account identifiers, ages and private safeguarding metadata are excluded from browser participant records.

Eligible non-sharing members may view the authorised count/list without publishing themselves. A private notice explains their own setting. No hidden-user count or indication that a particular other person disabled sharing is exposed. Opted-in self is included once. Room ownership and moderation do not bypass consent; platform-owned rooms do not manufacture a human owner participant.

Every source must retain its current authenticated session, eligible adult account, enabled messaging, applicable tutor verification, active membership and original admission/history/restriction fence. The batch store reuses `canReadRoomMessages`, then restricts occupancy to **active** or **locked** rooms. Archived historical reading does not grant live occupancy. Draft, suspended, expired or ineligible-owner rooms cannot expose occupancy. Administrator or guardian status alone grants no participation authority.

Bilateral peer blocks filter the authorised population before count calculation and pagination. If Alice and Ben are blocked, neither sees the other; Claire's otherwise permitted view can still include both. Per-view revision fingerprints are computed from the filtered visible projection and the viewer's own sharing choice. Blocked-only or unconsented arrival/departure does not increment that viewer's revision or emit an unchanged summary. Fixed lease renewal and authoritative security recovery remain separate from activity notifications.

The existing `presence.preference_changed` database envelope invalidates room occupancy as well as private presence. No room IDs, names or activity data are added to that envelope. Withdrawing consent removes published presence without disconnecting messaging or removing durable membership. Confirmed room/account/session access loss clears occupancy and the existing protected workspace state; occupancy service failure alone leaves authorised HTTP messaging and draft recovery available.

## Lifecycle, leases and bounded work

Presence starts only after the existing room subscription is authorised and the visible room conversation publishes its scoped visibility. Signing in, opening the dashboard/directory/detail page or holding an otherwise inactive socket does not establish room occupancy. Hidden documents, explicit navigation/unsubscribe, sign-out and authoritative invalidation remove the affected contribution promptly.

Unexpected transport close/error or ping timeout may retain a server-controlled disconnect proof for at most **7.5 seconds**, further bounded by its session, room and cached-authority expiry. Explicit/security/privacy removal does not receive grace. Proofs use one indexed expiry queue; an old proof expiring cannot delete a newly authenticated replacement source. Session/user indexes also remove disconnected proofs on revocation. Empty occupancy structures are released.

Authorised summaries have a maximum **45-second lease**. The existing **30-second** room permission lease renews an unchanged summary on a fixed schedule; ordinary hidden activity cannot extend its displayed lease early. Clients clear expired summaries and pages rather than displaying a false zero. Reconnection reauthenticates and reauthorises the existing room subscription before publishing current visibility. Obsolete account, room, subscription and asynchronous result generations cannot restore earlier information.

| Bound | Implementation limit |
| --- | --- |
| Existing registered room sources | 20,000 per realtime process |
| Shared occupancy room entries | 20,000 |
| Distinct occupancy accounts in one room | 1,000 |
| Candidate session/admission proofs in one room | 2,000 |
| Batched block rows in one room snapshot | 20,000 |
| Pending occupancy rooms | 1,000; one coalesced entry per room |
| Active occupancy lookups | 4 |
| Disconnect proofs | 20,000 total |
| Participant page | 50; one retained page in the browser |
| Change coalescing | One shared 40 ms timer |
| Lookup result deadline | 2.5 seconds; late results are fenced |
| Expiry scheduling | One shared indexed timer for grace/work deadlines |

Capacity exhaustion makes the complete room occupancy temporarily unavailable; no truncated population is presented as a complete count. A timed-out database operation remains subject to the existing bounded pool/query timeouts and active-operation limit. New client actions use the existing source token bucket, with a 12-action burst and one replenished token per two seconds. Hiding is processed even when that bucket is exhausted. Participant acknowledgements also pass the existing outbound byte-admission check.

There are no persistent presence transitions, heartbeat writes, last-seen values, attendance records or conversation join/leave messages. The new persistent data is solely the privacy preference. Lightweight 3/10/25/50-connection workloads belong to the validation evidence below; these bounded design limits are not production capacity measurements.

## Realtime contracts and pagination

Contracts and exact runtime validators live in `shared/realtime/room-occupancy-events.ts`. Browser payloads cannot supply an account/session identity or arbitrary room name.

| Direction / event | Payload |
| --- | --- |
| Client `chat:room:occupancy-visibility` | `{roomId, subscriptionId, visible}` |
| Server `chat:room:occupancy` | `{version:1, roomId, subscriptionId, revision, onlineCount, sharing, validUntil}` |
| Server `chat:room:occupancy-unavailable` | `{version:1, roomId, subscriptionId}` |
| Client `chat:room:participants` | `{roomId, subscriptionId, revision, cursor?, limit?}`; limit 1–50 |
| Successful participant acknowledgement | `{ok:true, roomId, subscriptionId, revision, onlineCount, participants, nextCursor, validUntil}` |
| Rejected participant acknowledgement | `{ok:false, code}`; `INVALID_INPUT`, `NOT_AVAILABLE`, `UNAVAILABLE`, `RATE_LIMITED` or `STALE` |

Each participant is exactly `{participantId, displayName, roomRole, isSelf}`. Room roles are `owner`, `moderator` or `member`. IDs are process-keyed, room-scoped HMAC projections, so the same account's public identifier differs across rooms. They are not persistent account identifiers.

Revisions are monotonic decimal strings scoped to the existing view/subscription. They change when that viewer's visible projection or own sharing state changes, or when the viewer explicitly requests a rate-approved visible resynchronisation. The latter advances only that view's revision, allowing safe recovery above the client's stale-response floor without extending cached authority or notifying other viewers. The online count covers the whole authorised population, including people beyond the loaded page. Ordering is owner, moderators, then members, with approved label and opaque-ID tie-breaking. Participant cursors contain only an encrypted offset and are authenticated with the current room, viewer, session, subscription, admission fence and revision as associated data. No internal identity is base64-encoded into a readable cursor.

A changed revision makes old pages/cursors stale. The client clears stale pages and may request one fresh summary before retrying an open list. This is bounded recovery, not permanent polling. A service restart changes ephemeral identifiers/cursor keys; clients establish a fresh authorised view.

## Client interface and isolation

The existing membership count/capacity remains in the header. The online button includes text, an optional green indicator and an explanation that only consenting permitted members are counted. Unknown/unavailable state uses a status message rather than an exact zero.

At viewport widths of at least 1,280 px, the participant list uses a collapsible **280 px** right sidebar. Narrower layouts use the existing accessible Dialog as a right-hand sheet, bounded by viewport/safe-area dimensions. The interface includes an accessible heading/list, close control, Escape/focus handling, focus restoration to the trigger, initials, owner/moderator labels, `(You)`, and bounded **Next 50 people** / **Start of list** controls.

The conversation is not remounted when the panel opens or closes. Message history, current draft, rejected text, unknown sends, reading position and existing live subscription remain owned by the original workspace. `use-room-occupancy.ts` and `room-occupancy-controller.ts` own only supplementary state, one participant operation, a bounded pending bit and the lease timer. Closing the panel removes its DOM while retaining at most one authorised 50-person page in memory; reopening reuses it only within the same current source, scope, revision and lease. This avoids repeated identical roster requests consuming the unchanged source action budget. Closing invalidates pending acknowledgements. Revision changes, occupancy unavailability, hidden/BFCache, reconnect, account/scope change, lease expiry and disposal clear the cached page. Occupancy events are separate from message hints and cannot trigger HTTP history retrieval.

## Database and deployment

Apply **`026_chat_room_presence_privacy.sql` before deploying these web/realtime binaries**. The additive migration introduces `account_presence_preference."shareRoomPresence" boolean NOT NULL DEFAULT false` and updates the existing guard/notification functions. The common optimistic preference version advances for changed privacy fields. The receipt-specific generation advances only for receipt-setting changes. Earlier migrations are unchanged; existing private preferences and messaging data are retained.

Realtime does not migrate the database or write this preference. Retain its existing restricted session/user/profile/identity/block and room-policy grants. Add only these new SELECT columns, substituting the deployed schema/role:

```sql
GRANT SELECT (name) ON TABLE public."user" TO realtime_service;
GRANT SELECT ("shareRoomPresence")
  ON TABLE public.account_presence_preference TO realtime_service;
```

The restricted web writer also needs SELECT/INSERT/UPDATE authority for the new preference column alongside its existing preference privileges. No DELETE or presence-transition write grant is introduced. Current readiness checks require the migration, existing enabled privacy triggers, and the new SELECT columns when chat tables are present; a missing grant fails readiness safely. See the complete [realtime permissions guide](realtime.md#database-permissions).

Retain the existing same-database configuration, exact web-origin allowlist, ticket authentication and direct/session-preserving PostgreSQL listener. No new environment variable, service, dependency or connection pool is introduced. Run **one realtime service replica** for this implementation. Its in-memory views are correct for that deployment topology; independent replica maps cannot provide a global room count or roster. Horizontal replication requires a future distributed occupancy implementation behind the service boundary, not an assumption that PostgreSQL invalidations distribute live sockets.

Restarting realtime discards occupancy only. Durable membership, messages and privacy preferences remain intact. No rollback procedure should drop populated privacy data to revert this optional interface.

## Manual verification

Use fictional eligible accounts in an explicitly disposable local environment. Do not seed, probe or test against Railway production resources.

1. Apply migrations through 026 with the migration principal, grant the new narrow columns, start the existing web/realtime services and confirm realtime readiness. Keep the realtime replica count at one.
2. Sign in using separate profiles as a verified adult tutor, adult student and adult parent/guardian who are genuine members of the same active room. Confirm membership/capacity is unchanged and room sharing starts disabled.
3. In each account's Privacy settings, read the exact label/role consent preview and enable room sharing. Open the room conversation. Confirm the permitted count and list update without refreshing or adding message-history requests.
4. Open another tab/device for one account. Confirm it appears once; close one source and confirm the remaining source retains it. Navigate away or hide the final room source and confirm prompt removal. A brief unexpected transport interruption may use the bounded grace period.
5. Disable room sharing without leaving chat. Confirm the account disappears from other permitted lists while its messaging connection and HTTP composer still work. Check that private-message presence retains its separate setting.
6. Block two ordinary members in either direction. Confirm each viewer's count/list excludes the other, while an unrelated member retains the permitted population. A non-member, administrator without participation membership, or guardian relationship alone must not retrieve occupancy.
7. Open/close the desktop sidebar and narrow-screen sheet while retaining a draft and reading older history. Check keyboard navigation, Escape, close focus restoration, touch targets and no horizontal overflow at 320/375/390/768/1024/1440 px. Receive a normal message and verify canonical message ordering remains intact.
8. Reconnect, revoke a member/session, lock/archive/suspend a room and restore valid access through the normal workflows. Confirm temporary occupancy failure shows unavailable information without disabling authorised chat; confirmed access loss clears all protected workspace copies.

For automated browser verification, use the existing disposable `CHAT_TEST_DATABASE_URL`, `CHAT_LIVE_BROWSER_WEB_URL`, `CHAT_LIVE_BROWSER_REALTIME_URL` and optional `CHAT_LIVE_BROWSER_SCREENSHOTS` conventions with a compatible production build, then run `npm run chat:test:occupancy`. Generated screenshots and measurement JSON belong under `dist`, outside the commit. Never publish tickets, cookies, credentials or real participant information.

## Executed validation

Current local verification uses Node 24, PostgreSQL 17 in two sequential disposable containers restricted to two CPUs/512 MiB (at most one active), and the installed Chromium browser. The normal developer databases and five pre-existing containers were excluded. Logs, credentials, screenshots and generated measurements stay in ignored `dist/ts-chat-010/` and `dist/ts-chat-010-ci-fix/`.

| Check | Result | Wall time |
| --- | --- | --- |
| `npm run chat:typecheck` | PASS, including expanded migration regressions | 11.62 s |
| `npm run realtime:typecheck` | PASS, production and server-test projects | 10.13 s |
| `npm run realtime:client:typecheck` | PASS | 11.57 s |
| `npm run chat:test` | 695 passed; zero failures/skips | 59.23 s |
| `npm run realtime:test` | 515 passed; zero failures/skips | 22.27 s |
| `npm run lint` | PASS, no warnings | 35.04 s |
| `npm run build` | PASS | 26.68 s |
| `npm run realtime:build` | PASS | 2.95 s |

PostgreSQL checks passed: the new occupancy policy suite (10), additive migration/privacy suite (3), affected private-presence suite (16), existing account privacy suite (18), and corrected existing live-room suite (9). The migration tests cover populated 025 upgrades, clean installation through 026, unchanged existing row fingerprints, default-off behaviour, legacy v1/v2 contracts, independent preferences and optimistic versions. Restricted-role tests and real browser-service startup verify the narrow grants, deny contact/history/secret columns and deny preference writes.

Development runs found and corrected two availability/efficiency defects: an unchanged cached lease could be rejected after explicit room resynchronisation, and repeated panel toggles discarded/re-requested the same authorised page. Regressions now cover per-view resynchronisation without signalling other viewers, stale cursors, monotonic leases, bounded cached pages, hidden/scope changes, delayed acknowledgements and unmounted participant DOM. An existing PostgreSQL block test also needed an explicit client delivery barrier before recording its baseline; its no-blocked-message assertion is unchanged and its full suite subsequently passed. Initial browser/test setup and validation-wrapper failures were corrected, including privacy-page navigation, confirmed-only checkbox handling, effective default-off comparisons and separating paced block recovery from occupancy-only measurements. No existing policy assertion or admission limit was relaxed.

`npm run chat:test:occupancy` passed **8/8**, with no failures/skips, in **52.08 s**. It exercises effective zero and self-only states, explicit label consent, three consenting accounts, owner/moderator/self labels, another-tab deduplication, departure without membership removal, unrelated-account denial, live withdrawal/re-enabling, bilateral filtering, all six responsive widths, scrollable ordered history, preserved drafts, realtime restart and confirmed revocation. Occupancy-only actions produced **zero message-history requests**. The final browser result contains **zero duplicate participants, zero JavaScript errors, zero retained subscriptions and zero retained occupancy timers**; maximum observed active occupancy work was **one**, below the configured four-operation bound.

The workload uses three rendering browsers plus additional authenticated Socket.IO clients, with all 50 durable members and their explicit preferences prepared before measurement. Initial history/authority loading precedes each cohort baseline. Counts in all three browsers matched the full authorised roster, including at the 50-person page boundary. Deterministic unit coverage separately retrieves a complete 62-person population in 50/12 pages and rejects stale or cross-viewer cursors.

| Distinct accounts / room sources | Additional socket clients | Cohort + roster check | Occupancy batch lookups | Occupancy summary events | Realtime DB connections |
| --- | --- | --- | --- | --- | --- |
| 3 | 0 | 255.79 ms | 0 (current cache) | 0 (unchanged) | 4 |
| 10 | 7 | 297.11 ms | 1 | 10 | 5 |
| 25 | 22 | 342.48 ms | 1 | 25 | 5 |
| 50 | 47 | 575.59 ms | 4 | 184 | 5 |

Each cohort reported zero duplicate rows, zero occupancy-only history requests, zero occupancy PostgreSQL notifications and unchanged room/member/message/audit/profile/preference row fingerprints. Legitimate authentication-ticket writes are excluded from that presence-write claim. The realtime pool remained capped at four, with one separate notification listener. The 50-source burst needed four shared snapshots while authority admission progressed; it did not query per recipient. These are snapshot-operation counters, not individual SQL-statement counts.

Signed runner heap deltas were +7,006,064 / +8,309,080 / −5,823,208 / +4,353,192 bytes; RSS deltas were +2,101,248 / +102,400 / +3,026,944 / +13,168,640 bytes. The process includes the test runner and embedded realtime service, excludes Next.js/browser processes, and is affected by garbage collection. The single observations do not establish a production memory budget, percentile latency or production capacity.

Screenshots at **320, 375, 390, 768, 1024 and 1440 px** were inspected. The mobile/tablet dialog stays inside the viewport with readable names and a reachable close control; desktop uses the 280 px sidebar alongside scrollable history and the composer. Automated checks confirmed no horizontal overflow, Escape/close behaviour, trigger-focus restoration, stable reading position and retained composer text. Screenshots contain only fictional accounts and remain ignored.

`npm run chat:test:live` passed **12/12**, with zero failures/skips, in **66.30 s**, reusing the same compatible production build. This includes ordered live delivery, multiple tabs, room isolation, blocked-author suppression, reconnection, access loss, locking, listener recovery and its existing controlled workloads. Affected private-presence/read-receipt React checks also passed (38/38); the unrelated full private-browser journey was not repeated.

Guarded cleanup passed: all three isolated databases had zero remaining client backends, fixture schemas and temporary roles. Exactly the labelled owned container was stopped once, and its anonymous volume disappeared. All five original containers retained their recorded identity, running/start state and resource settings; the cached image remained. Ports 64889/3100/3101/3102 were free. No database operation ran after the owned container stopped. Final local checks have no unresolved failure or skipped test.

Initial GitHub verification passed the application job but failed 25 of 269 messaging database checks: migration 026 had inadvertently replaced the newer notification-aware privacy guard with older guard semantics, and one legacy test treated newly supported API version 3 as unknown. The correction retains the complete migration 016 guard plus room consent, including both notification flags in shared versions and independent email/read generations. The legacy unknown-version assertion now uses version 4. The migration regression now tests all five consent fields, post-upgrade updates/no-ops, generation independence, notification behaviour and marker protection; it also has an explicit CI step. A new disposable database run passed **96/96** directly affected migration, room occupancy, push, email and receipt checks in **61.23 s**, with zero failures/skips. Its subsequent guarded cleanup also passed with all five original containers preserved and no database operation after stopping the new owned container.

## GitHub delivery

Deliver on `feature/ts-chat-010-room-occupancy-and-participants` using the commit subject `feat(chat): implement privacy-aware live room occupancy and participant lists`, normal push, and a new pull request targeting `main` titled **TS-CHAT-010 — Live room occupancy and participant lists**. The PR and final delivery report identify the exact reviewed remote SHA, CI outcomes and working-tree status. This ticket does not authorise an automatic merge or Railway deployment.

## Remaining limitations

- Occupancy is deliberately single-replica and ephemeral. It is not attendance history or a last-seen service.
- Oversized rooms/source populations/block sets and transient infrastructure failures receive complete temporary unavailability, preserving chat functionality.
- A participant's absence is not evidence that they are offline; privacy, visibility and current authority determine the published set.
- The participant list exposes no private-messaging launch, profile navigation, moderation menu, typing, unread count, reactions or other later-ticket functionality.
- Local correctness and visual checks are complete; independent senior review should examine the privacy boundary, per-view resynchronisation, lease and cursor fences, hidden-view cleanup and single-replica operational assumptions before release.
