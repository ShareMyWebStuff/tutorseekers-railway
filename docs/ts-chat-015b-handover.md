# TS-CHAT-015B — Member removal, restriction, banning and reinstatement

## Scope and source control

This extends the existing TS-CHAT-015A dashboard and its member-details dialog. Posting mutes, expiry-based bans, role promotion/demotion, ownership transfer, account-wide sanctions and new realtime infrastructure are excluded. TS-CHAT-015C/D continue on the same branch and PR.

Branch: `feature/ts-chat-015-member-management`; existing draft PR #10 retains its base `feature/ts-chat-014-message-moderation` at `ea276ca26b706cb28677c487c5f041351f0e6fca`. Reviewed baseline `bca3a9640f315f751e5bbef208f3c489eb7b1be1` was the fetched branch head, with no subsequent preflight commits or unrelated working changes. No new branch/PR, merge, force push, previous-branch change or deployment is included. Final commit, remote SHA and Actions verification are recorded in the existing PR delivery notes and completion report.

## Reused architecture and actions

The implementation reuses canonical `chat_room_member`/`chat_room_restriction` records, `resolveRoomModerationAuthority`, `canChangeMembership`, `canClearMembershipRestriction`, `withChatRoomTransaction`, existing membership audit events, protected references and the authenticated-encryption workflow codec. Existing public change/clear/deleted-member methods delegate to extracted transaction helpers, so dashboard actions and their protected receipt commit in that same transaction. The established lifecycle and generic audit metadata are preserved.

The existing three dashboard routes remain. A deliberate review exposes applicable **Remove member**, **Restrict member**, **Ban member**, individual **Clear restriction** and final **Reinstate member** capabilities. Removed/restricted/banned states all prevent ordinary reading, sending and participation; restriction is not the future posting-only mute. Retired accounts support only the existing applicable deleted-member removal path.

| Actor | Applicable membership actions |
| --- | --- |
| Platform administrator | Canonical platform oversight, including permitted lower-layer clears; compulsory ownership remains protected |
| Eligible tutor owner | Ordinary members and eligible moderator memberships in their own active room; cannot override administrator restrictions |
| Current room moderator | Eligible ordinary members in their active authorised room; cannot manage peers, owner, self or higher restrictions |
| Ordinary/former/restricted moderator or unrelated tutor | No membership moderation |

Every action reloads current actor/session/room/target state. Self-directed moderation is rejected, the compulsory owner cannot be removed, and no client role/ownership flag grants authority. Existing bilateral-block/protected-target concealment from 015A applies before action discovery. The older known-target internal CAS exception remains separate from dashboard discovery.

## Layers and reinstatement

Authority rank and severity are independent. Effective severity remains `banned > restricted > removed`. An administrator removal therefore does not erase an existing moderator ban. Clearing identifies exactly one current authority layer and version; the interface explains when another restriction remains. Lower managers see only permitted layer metadata and the existing higher-authority existence indication, never protected higher-layer notes or reasons.

Captured imposing authority survives demotion/retirement. Weaker replacements, role changes and fresh memberships cannot bypass an active layer. Final clearing uses the canonical restoration path, checking current manager, account/age/messaging/tutor/audience eligibility, owner eligibility, bilateral blocks, lifecycle/expiry, capacity and remaining layers. Discovery omits currently unavailable final restoration; an already-issued operation rechecks those conditions and retains the canonical capacity error if the final slot has since been filled.

Restoration establishes a new generation and continuous-admission timestamp/history boundary, resets former moderator powers to ordinary membership and preserves original messages/reports/audits. Prior private notification authority is not silently restored; existing TS-CHAT-013 admission-scoped rules remain authoritative. Clearing a nonfinal layer leaves the strongest remaining restriction effective.

## Protected reasons, audit and migration

Nine approved reason codes cover harassment, abusive behaviour, inappropriate content, spam, disruptive behaviour, repeated violations, safeguarding, administrative correction and Other. Other requires explanatory information; optional notes are bounded to 2,000 Unicode characters and reject invalid database text. Safeguarding reason selection is administrator-only under the established protected-authority rule. No GET, ordinary audit projection, participant response, application log or realtime frame returns protected reasons/notes.

Migration **032_chat_room_member_moderation_operations.sql** adds one protected append-only operation/receipt table. This is necessary because generic membership audit metadata deliberately forbids sensitive free text, while TS-CHAT-014 evidence storage belongs to a message case. It is not a second lifecycle or restriction table. No existing membership/history/audit row is rewritten or deleted by the migration.

The receipt records protected actor/target, historical authority, room/action, approved reason and notes, previous/resulting membership state, separate CAS/admission fences, client operation reference, fingerprint, database timestamp and actual canonical audit IDs. Its guard verifies matching canonical room/actor/target evidence and resulting state. Only an explicitly installed operation collector adds `RETURNING id`; existing room operations retain their original plain INSERT and remain compatible with INSERT-only audit writers. No duplicate generic membership audit events are added. An audit or receipt failure rolls back membership, layers, audits and pending transactional invalidations together.

Apply migration 032 before compatible action handlers. The action-serving web role requires **SELECT, INSERT** on `chat_room_member_moderation_operation`, plus SELECT on the five canonical audit reference columns used by the receipt guard, alongside existing canonical table permissions. This opt-in action requirement does not broaden the grants of existing INSERT-only room writers. Do not grant UPDATE, DELETE or TRUNCATE. **Realtime requires no grant on this protected table.** Example, after substituting the established web role:

```sql
GRANT SELECT, INSERT ON chat_room_member_moderation_operation TO application_web_role;
GRANT SELECT (id, "roomId", "actorIdentityId", "targetIdentityId", "eventType")
  ON chat_room_audit_event TO application_web_role;
```

Rollback disables/removes the new action entry points while retaining the additive table, reasons, receipts, canonical restrictions and audit history. Retention/deletion policy is a separate product/security decision; this implementation does not purge evidence.

## API, concurrency and client behaviour

Existing list/detail DTOs remain unchanged. `GET .../members/manage/[memberRef]/actions` returns a separate safe review with current capability tokens and allowed reasons. `POST` to that endpoint accepts only `token`, `clientActionId`, `reasonCode`, optional `notes` and `confirmed:true`; room/member references come from the route. No raw identity or caller-selected authority is accepted. Existing origin/JSON/size/session-scope controls and private no-store responses apply. Workflow allowances remain 120 reads/minute and 20 writes/minute by default.

Opaque tokens bind account/session, room/current manager authority, target, generation, continuous admission, version, restriction revision, intended action and specific layer/version. Target account/identity and room locks fence promotion, retirement and concurrent membership actions. Durable actor/operation uniqueness and request fingerprints make identical retries idempotent; changed requests, newer admissions or superseding state conflict instead of applying an old dialog to new membership.

The dialog requires a reason and explicit consequence confirmation, prevents duplicate pending submission and provides success/conflict feedback. Temporary failures retain the same protected in-memory payload for deliberate retry. Confirmed access loss, account/session changes and security uncertainty clear it; stale responses cannot restore it. Conflict recovery reloads authority without automatically repeating the destructive action. Successful actions refresh safe details, list and counts while preserving filters, with pagination retained where valid or reset when its anchor becomes stale. Notices distinguish a successful clear from complete reinstatement and explain filtered-out targets.

## Existing realtime integration

Canonical writes continue through migration 029's exact membership invalidation pathway. No new event type, broker or socket is added, and no broad room-wide reset replaces an exact subject event. Message/history/occupancy/typing/unread/notification eligibility uses committed canonical membership state. Unaffected eligible members retain access. The CHAT-R22 progress correction remains unchanged and is covered by focused retained regression tests. Sustained integration/performance qualification remains 015D.

## Focused validation

| Validation | Recorded result |
| --- | --- |
| New reason/token validation and retained 015A data units | **6/6** new and **14/14** retained PASS |
| New action API and retained read-only API units | **8/8** new and **13/13** retained PASS |
| Action client and retained 015A client units | **12/12** new and **11/11** retained PASS |
| Member React tests | **8/8 PASS**, five retained and three new |
| New action PostgreSQL suite | **17/17 PASS**, including canonical audit/receipt rollback; repeated only after the audit-grant correction as part of the 19/19 check below |
| Retained 015A functional PostgreSQL | **13/13 PASS**, 3.106s |
| Existing authority/foundations/lifecycle/management PostgreSQL | All **91 records passed** within the first mixed command; that whole command also had new-test failures and is not labelled a complete pass |
| Focused authority/lifecycle/realtime CHAT-R22 regressions | **143/143 PASS**, 5.889s |
| Final audit-grant compatibility PostgreSQL | **19/19 PASS**, 13.499s: all 17 action records plus both unchanged restricted writer principals |
| `npm run chat:check:locale` | **PASS**, explicitly isolated database |
| `npm run chat:typecheck` | **PASS**, including final execution after compatibility and browser-fixture corrections |
| `npm run lint` | **PASS**, clean, 36.394s; final changed repository/fixture lint also passed |
| `npm run build` | **PASS**, 15.622s, `final-build-2`, after audit-grant correction |
| `npm run chat:test:member-management` | **16/16 PASS**, 15 functional scenarios plus parent; 39.978s Node / 40.367s wrapper, natural exit 0, `final-member-management-browser-2` |
| Whitespace, final source status and environment cleanup | Whitespace checked; intended changes reviewed. Final cleanup **PASS**; clean committed status and remote verification recorded at delivery. |

Counts include parent records and may overlap retained command families; they are not an aggregate unique-scenario count. Exact final command/browser results replace pending fields before delivery. Existing GitHub Actions checks remain enabled. No unrelated full local suite, full benchmark or extended load test is part of this ticket.

The first mixed PostgreSQL command completed 108 records with 100 passes and eight failures: seven new children and their parent. Existing records passed. Some negative tests did not accept explicit canonical `UNAVAILABLE` denial reasons; their predicates were corrected to accept only the specific observed policy reasons, retaining the generic message check. Fixture names also changed from random hex fragments to a deterministic approved display label. A controlled example confirmed that some digit-heavy hex labels can trigger the existing contact-name projection, but the exact originally failed labels were not retained, so that mechanism is not asserted as the proven cause of every missing fixture result. The corrected new suite passed 17/17 without weakening protected-name or permission policy.

## Acceptance coverage retained rather than duplicated

| Ticket requirements | Focused new or retained evidence |
| --- | --- |
| 1–10: actor, target, owner/self/peer and session authority | New [action PostgreSQL tests](../tests/integration/chat-member-management-actions.test.ts), action API/validation units and [canonical authority tests](../tests/integration/chat-authority.test.ts) |
| 11–20: statuses, bypass prevention, immutable history and unrelated/private scope | New action tests plus [foundations](../tests/integration/chat-foundations.test.ts) and invitation restriction/application checks at [the existing workflow suite](../tests/integration/chat-invitations.test.ts#L91) |
| 21–27: independent layers, severity, historical authority | New receipt/layer checks and existing authority overlapping-layer and demotion/retirement cases ([authority suite](../tests/integration/chat-authority.test.ts#L95)) |
| 28–35: current restoration eligibility, capacity, blocks, role reset and history | New action tests; canonical safeguarding/block/capacity cases ([authority suite](../tests/integration/chat-authority.test.ts#L154)); existing moderator reset and new-admission workflow cases |
| 36–43: stale/concurrent actions, idempotency and mandatory audit atomicity | New action CAS/receipt/audit failures; retained canonical concurrency and failed-audit rollback cases |
| 44–50: exact invalidation, protected room access, unread, alerts and unaffected peers | New committed-action integration case; [notification eligibility](../tests/integration/chat-notification-preferences.test.ts#L182), existing occupancy/typing authority checks and CHAT-R22 progress regressions |

The compact real-browser suite retained all nine 015A scenarios and added six combined action scenarios covering all twelve requested 015B journeys: removal, count/status refresh, actual lost target access, eligible restoration, restriction/ban, higher-authority review, administrator clearing, invalid reasons, cancellation, real conflicting updates, keyboard focus and mobile dialogs. The final complete run passed **16/16** with five real fictional Better Auth personas, zero browser errors/web error chunks and successful browser/web/realtime/schema cleanup. The final run required zero session-quota retries and terminated naturally.

The first complete attempt passed fourteen functional scenarios before its final account-switch helper encountered HTTP 429 retrieving the current session (14/16 records passed, 41.509s Node). The fixture now allows at most two extra current-session requests only after an observed 429 and its validated server retry deadline. It never caches a previous identity, resets quotas or raises limits. The original response's deadline was not retained, so no value is invented. The account-switch assertion remains unchanged. Two complete runs followed an observed failure and final corrections; no three-run requirement or third complete run was introduced.

Review also caught that unconditional audit `RETURNING id` would broaden the old INSERT-only tutor principal's requirements. Ordinary canonical operations now retain their original plain INSERT; only explicit moderation collection returns IDs. Both existing restricted-writer tests passed with unchanged grants, together with all 17 new action records. Only the new action-serving principal needs the documented safe audit-column SELECT grant.

A separate read-only final environment audit verified zero fixture/other user schemas, other client backends, temporary roles and unexpected databases. Only the owned disposable container and its anonymous volume were removed; five pre-existing containers and four protected volumes were preserved, all three ports rebound and private configuration removed. Raw logs, screenshots and cleanup evidence remain ignored under `dist/ts-chat-015b/`.

## Remaining limitations and TS-CHAT-015C

Protected notes have no new browser inspection/history endpoint; authorized operational database access and evidence retention policy remain separate concerns. Existing optional realtime-disabled behaviour still rechecks each server request and foreground boundaries but cannot supply immediate remote push withdrawal while continuously focused. This work does not claim production capacity or human screen-reader qualification.

TS-CHAT-015C adds temporary/permanent **posting-only mutes** without redefining removed/restricted/banned membership. Notification preferences, automatic membership-ban expiry and role/ownership workflows remain outside this implementation. TS-CHAT-015D supplies full integration, sustained performance and wider regression qualification.
