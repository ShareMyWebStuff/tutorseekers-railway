# Tutor teaching rooms

## Member management dashboard (TS-CHAT-015A/B/C)

Eligible owners can choose **Manage members** on their room management page to open `/tutor/chat-rooms/[roomId]/members`. Current room moderators have the shared `/chat-rooms/[roomId]/members/manage` entry through the conversation. Search, filtered counts, pagination and details include only permitted membership metadata; blocked or protected targets remain concealed. Currently authorised removal, restriction, banning, reinstatement and independent posting-mute actions require reasons and confirmation. Owners/moderators cannot override higher-authority layers, and posting mutes preserve otherwise authorised reading and membership. See the [combined member-management guide](chat-room-member-management.md) for permissions and deployment, and the [015D handover](ts-chat-015d-handover.md) for current qualification. The [015A handover](ts-chat-015a-handover.md) retains its original read-only evidence.

## Message report review (TS-CHAT-014)

Eligible owners can open **Review message reports** from an available teaching-room management page; authorised conversation investigators have the same entry in the workspace. The room-scoped routes are `/chat-rooms/[roomId]/moderation` and `/chat-rooms/[roomId]/moderation/[caseId]`. Filters, bounded results and outstanding case counts are separate from message unread counts. Another tutor's room is not accessible through these routes.

Queue and case metadata contain no message bodies or identifying report explanations. **Inspect reported message** requires an explicit reason and an audit before returning one permitted original target and protected investigation activity. Owners/moderators have no reporter-identity inspection control. They cannot investigate their own messages or reports, inspect platform-only safeguarding cases, or override a higher-authority decision. Escalation immediately withdraws lower-level access while retaining the committed report and audit.

Removal and restoration use separate state; original messages remain immutable. Significant actions require confirmation, current case revision and the applicable reason. Temporary failures permit explicit retry; stale decisions are not automatically repeated. Account/session uncertainty, role loss, disconnection and hidden presentation clear protected evidence. Normal chat history, draft, reading anchor, typing and occupancy remain independent.

This workflow requires migration 031, reviewed grants and compatible web/realtime readers before `CHAT_ROOM_MODERATION_ENABLED=true`. Disabling writes during rollback must retain removal filtering, reports and immutable audits. See the [moderation guide](chat-room-moderation.md) for the full policy and deployment constraints. Historical ticket descriptions below retain their original scope.

TS-CHAT-003 lets eligible tutors create and manage their own teaching rooms. It reuses the existing accounts, protected identities, chat permissions and PostgreSQL records. TS-CHAT-006 adds member join/leave screens and TS-CHAT-007 adds the invitation/approval sections below. Live group messaging and video lessons remain later features. Historical TS-CHAT-003 verification remains in its [handover](ts-chat-003-handover.md); current invitation validation belongs to the [TS-CHAT-007 handover](ts-chat-007-handover.md).

## Membership requests and invitations

On an authorised active room's management page, use **Membership requests** to review bounded pending applications, approve an eligible applicant or confirm a decline. Full-room approval leaves the application pending. A member's request supplies consent; sending an account identifier alone cannot enrol them. Members may cancel their own pending requests, and a decline imposes the default 24-hour reapplication cooldown.

Choose **Invite members**, search an approved display name and select a currently eligible member from an existing authorised direct-messaging relationship. Search excludes arbitrary accounts, email addresses and contact details. A seven-day invitation creates no membership until its recipient explicitly accepts under Chat Rooms → Invitations. **Invitations** shows bounded history and permits revoking outstanding invitations. Decline imposes a default 24-hour reinvitation cooldown. Current ownership, eligibility, blocks, lifecycle, capacity and restriction authority are checked again at admission; previous moderator roles are never restored. See the [workflow guide](chat-rooms.md#room-invitations-and-membership-approval-ts-chat-007) for security boundaries and local instructions.

## Eligibility and dashboard access

You need a current authenticated Tutor account, confirmed adult age, verified tutor status, enabled messaging and no applicable account ban, suspension or restriction. Tutor role alone is insufficient. Registration does not automatically verify a tutor, confirm age or enable messaging. Missing or incomplete eligibility fails closed.

An eligible tutor sees **Dashboard → My Teaching Rooms → Manage my rooms**, plus a create action. An unverified tutor sees explanatory information without a working creation action or a link to an invented verification workflow. Students and parents/guardians have no tutor-management controls. Administrators keep their separate **Administration → Manage chat rooms** workflow.

| Route | Purpose |
| --- | --- |
| `/tutor/chat-rooms` | Your rooms, statistics, search and filters |
| `/tutor/chat-rooms/new` | Create a teaching room |
| `/tutor/chat-rooms/[roomId]` | Manage one owned room or view its permitted suspended summary |
| `/tutor/chat-rooms/[roomId]/edit` | Edit an eligible, nonsuspended owned room |

Every page and HTTP operation independently checks the current session, eligibility and protected owner identity. Another tutor's private room and a platform room are concealed from tutor management, including direct URLs and requests. Ordinary membership in someone else's room does not place it in My Teaching Rooms.

## Your overview and counts

The overview shows only rooms you own, including drafts, locked and archived rooms. A permitted suspended room is represented by its minimum safe name/status summary; its configuration, membership totals, version and administrative activity are withheld.

Statistics describe your complete owned dataset independently of current filters. Active-room statistics reflect stored lifecycle status; expiry/effective availability is displayed separately. Active memberships count membership records, not unique students or people online, and the compulsory tutor owner occupies one slot in every room, including a draft. Suspended-room membership details are excluded from the tutor aggregate.

For an eligible tutor with no rooms, **Create your first teaching room → Create your first room** opens the form. No dummy room data is shown to ordinary accounts.

Submit **Search rooms** to search owned room names, subjects and education levels. Filter by status or visibility and choose most recently updated, newest, oldest, name A–Z or name Z–A. **Clear filters** restores the initial list. URL search parameters preserve the selected dataset. Pages are bounded to 20 with deterministic keyset ordering; filters/cursors cannot switch ownership. Suspended summaries do not disclose hidden configuration through visibility filters or hidden timestamp ordering.

## Create a teaching room

Choose **Create room**, enter the configuration and select **Save as draft**. Private visibility and draft saving are the safe defaults. **Create and publish** requires explicit confirmation and does not change private visibility. Success opens the saved room and announces its status after persistence.

| Field | Rule |
| --- | --- |
| Room name | Required, 3–100 meaningful Unicode characters |
| Description | Optional plain text, at most 2,000 Unicode characters; may become discoverable according to visibility/eligibility |
| Subject / Education level | Optional, at most 100 Unicode characters each; use the existing free-text metadata model |
| Visibility | Private, approval required or public |
| Audience | Eligible adults, verified adult tutors, adult students, or adult parents/guardians |
| Posting permissions | Everyone in the room, owner and authorised moderators, or only the tutor owner |
| Maximum members | Default 30; maximum 100; includes you |
| Room rules | Optional plain text, at most 5,000 Unicode characters; no rules are inserted without your choice |
| Expiry date and time (UTC) | Optional valid future UTC timestamp; no expiry by default |

**Private** is hidden from ordinary discovery and uses explicit recipient acceptance of an authorised invitation. **Approval required** uses member requests/current manager approval or an appropriately authorised invitation plus acceptance. **Public** permits discovery only by currently eligible accounts. Private visibility never bypasses adult safeguarding or membership rules. The tutor owner's canonical audience exception continues to allow ownership of an adult-student or adult-guardian room without admitting other ineligible people.

**Only me** stores an announcement-style posting policy; reading remains independently governed by eligibility and membership. This ticket does not introduce a message composer. Unsupported supervised education groups, under-18 or unknown-age participation, automatic guardian access and arbitrary client-defined eligibility are unavailable.

The server assigns tutor ownership, owner and creator from the current protected identity. Creation atomically commits the room, exactly one active compulsory owner membership, durable request record and corresponding audit events. It does not enrol students/guardians or allow the owner to leave the compulsory membership. A room with capacity one is valid but has no spare place for another member.

## UTC expiry, validation and editing

Enter expiry explicitly in UTC. Check any conversion from local UK time across daylight-saving boundaries; UTC itself does not change for daylight saving. Invalid dates and new past expiry values are rejected. Editing an unrelated field preserves the authoritative existing expiry rather than silently shifting it. Expiry is evaluated against current authoritative time and needs no new background worker.

Validation errors identify fields, announce an error summary and preserve valid input where safe. Save failure never silently publishes a draft or displays success before commit. Existing expired rooms remain unavailable for participation; authorised configuration corrections may update expiry where canonical management policy permits.

Choose **Edit room** to change name, description, metadata, visibility, audience, posting mode, capacity, rules or expiry. Identifier, ownership, original creator/time, membership history, message sequence and stored history remain immutable. The server rejects unexpected ownership/account/moderation fields. Capacity cannot be reduced below current active membership, including the owner, and this is checked transactionally against concurrent admissions.

Privacy or participation changes require confirmation, including broader visibility/audience/posting and an imminent expiry. Changing visibility or audience does not enrol or approve members, remove restrictions, expose history to nonmembers or reset history boundaries.

Every edit/lifecycle operation carries the observed room version. If an administrator or another current session saves first, the stale request fails with **This room has changed since you opened it. Review the latest settings before saving your changes.** Unsaved values are retained where safe; review and deliberately reload before retrying. Newer settings are never silently overwritten.

## Lifecycle and platform suspension

| Current state | Canonical tutor-owner actions |
| --- | --- |
| Draft | Publish to active, archive |
| Active | Lock, archive |
| Locked | Unlock to active, archive |
| Archived | Restore to active when eligible |
| Suspended | No tutor lifecycle/configuration actions |

Each action requires explicit confirmation and current authority/version. Locking retains permitted reading for existing eligible members and stops new messages/memberships. Unlocking rechecks expiry, owner eligibility and room configuration. Ordinary lifecycle locking has no separate administrator-provenance restriction in the current domain: an eligible owner may unlock a canonical locked room. A platform **suspension** is different and cannot be reversed by its tutor owner.

Archiving closes new messages and admissions, preserving records under current access rules. Restoration requires current eligibility, ownership, version, supported configuration and valid expiry. Messages, membership generations, history boundaries and independent restrictions survive. Banned/removed members are not automatically reactivated. Permanent deletion and ownership transfer are unavailable.

For an administrator-suspended owned room, the permitted presentation is **Room suspended — This room has been suspended by TutorSeekers and is currently unavailable.** Tutors cannot edit, publish, unlock, archive/restore around it or retrieve internal administrative notes, reporters, incident data, audit records or membership counts. There is no invented support/appeals workflow.

An administrator also cannot archive a suspended room directly. They must make an explicit permitted restoration decision first. Rejected archival leaves suspension, protected history and independent member restrictions intact; ordinary authorised archived-room reading is unchanged.

## Session, verification loss and safe retries

Management forms are bound to the authenticated session using a server-controlled tutor scope separate from administrator scope. Signing out, switching accounts, losing eligibility or a room becoming suspended prevents a retained form from acting under new authority. Protected content is concealed when authority changes; same-session revalidation preserves safe unsaved form values. Protected room data is not stored in persistent browser storage or a shared public cache.

Temporary authority-check `429`/server errors, network failures and ten-second timeouts keep the same form mounted, hidden and inert. Values, original creation UUID, expected room version and document scope remain only in memory. The message **We couldn't check your access just now. Your unsaved changes have been kept. We'll try again shortly.** and **Retry access check** action explain recovery. Controlled retries honour Retry-After and use bounded backoff; controls cannot submit or receive keyboard/screen-reader access while concealed. Only a valid same-session/current-authority check restores the retained form. Confirmed access loss clears it, and a different account cannot inherit it. Recovery does not rebase an unsaved edit onto another administrator's newer version.

Confirmation dialogs, including portal-rendered publication dialogs, obey the same fence and cannot confirm or restore focus into concealed controls. Healthy background checks retain the open dialog and its focus.

Verification loss, role change, age uncertainty, messaging restriction, suspension or deletion prevents subsequent management operations. Existing ownership/history remains protected; no automatic transfer, deletion, promotion or re-verification occurs. Restoring eligibility still leaves independent administrator suspension effective.

A stable per-attempt UUID deduplicates creation for the authenticated tutor. Identical authorised retries return the original current safe result; changed payload reuse conflicts. Tutors cannot retrieve another tutor's or an administrator's request result. Eligibility/session checks run before replay, and a retry after room suspension returns only the permitted minimum summary. Expired-session or ineligible retries do not reveal retained data. A lost successful response can be retried without another room, owner membership or logical audit event.

Tutor budgets are independent from administrator and private messaging budgets. Current repository defaults are 60 reads and 10 writes per 60-second window, with bounded separate configuration. These protect storage before commercial quotas exist; no subscription quota is added. A `429` supplies **Retry-After**. Preserve the same logical request when retrying after that deadline; do not reset budgets or repeatedly resubmit stale configuration.

## Database and local fictional accounts

Apply additive `020_chat_room_tutor_requests.sql` with all pending migrations using `npm run db:migrate` on the intended private local connection. The tutor creation-request and tutor rate-limit tables are separate from migration 019's administrator tables. Earlier migrations, protected ownership and existing worker privilege separation are preserved. No new external infrastructure is needed.

Also apply additive `021_chat_room_lifecycle_and_audit_corrections.sql` for the current lifecycle and audit guards. Creation now records validated initial draft/active status in its single creation audit; historic entries stay unchanged. See the [focused corrective handover](ts-chat-003a-handover.md) and [historic suspension diagnostic](chat-rooms.md#historic-suspension-diagnostic).

Use only the existing guarded `tutorseekers_chat_development` fixture procedure described in [chat foundations](chat-rooms.md). Supply a private `CHAT_SEED_PASSWORD` and explicitly local `CHAT_SEED_DATABASE_URL`; `npm run chat:seed:local` refuses ordinary/production/Railway databases, adoption of existing accounts and changed configured profiles. Do not reset a normal developer database or automatically verify real people.

The extended synthetic manifest preserves its earlier accounts/rooms and adds the cases below. All emails end in `@example.test`; use the private fixture password, never a documented default password.

| Manual persona | Fixture email |
| --- | --- |
| Verified Tutor A | `ts-chat-001.tutor@example.test` |
| Verified Tutor B | `ts-chat-001.tutor-b@example.test` |
| Verified tutor with no rooms | `ts-chat-001.empty-tutor@example.test` |
| Unverified tutor | `ts-chat-001.unverified-tutor@example.test` |
| Restricted / under-18 / unknown-age tutors | `ts-chat-001.restricted-tutor@example.test`, `ts-chat-001.under-18-tutor@example.test`, `ts-chat-001.unknown-age-tutor@example.test` |
| Administrator | `ts-chat-001.admin@example.test` |
| Student | `ts-chat-001.student@example.test` |
| Parent/guardian | `ts-chat-001.guardian@example.test` |

Sign in as A and review public, private, approval, draft, locked, archived, suspended and full-capacity examples. B's private room must remain absent from A's management, even if A is an ordinary member elsewhere. Verify the unverified explanation, no student/guardian tutor controls and the separate administrator interface. Use two independent authenticated sessions for administrator-first edits and suspension. Do not invent a verification UI; eligibility changes for tests belong only in the owned synthetic fixture.

## Browser verification and troubleshooting

Root execution uses `CHAT_TEST_DATABASE_URL` for the named disposable `tutorseekers_chat_test`, never ordinary `DATABASE_URL`. The new browser command is `npm run chat:test:tutor`. Each invocation creates a nonce-owned schema, secret and fictional accounts and closes its own resources. Build with an explicitly isolated `NEXT_PUBLIC_REALTIME_URL` such as a reserved `http://127.0.0.1:3101` so compiled browser code cannot contact a normal local realtime service. No realtime or notification worker is needed for tutor management.

```powershell
$env:CHAT_TEST_DATABASE_URL = '<private disposable loopback PostgreSQL URL>'
$env:CHAT_TUTOR_BROWSER_WEB_URL = 'http://localhost:3100'
$env:NEXT_PUBLIC_REALTIME_URL = 'http://127.0.0.1:3101'
npm run build
$env:CHAT_TUTOR_BROWSER_SCREENSHOTS = 'dist/chat-tutor-browser/run-1/screenshots'
npm run chat:test:tutor
$env:CHAT_TUTOR_BROWSER_SCREENSHOTS = 'dist/chat-tutor-browser/run-2/screenshots'
npm run chat:test:tutor
$env:CHAT_TUTOR_BROWSER_SCREENSHOTS = 'dist/chat-tutor-browser/run-3/screenshots'
npm run chat:test:tutor
```

Review the actual eighteen required states, six widths and keyboard behavior. The reflow exercise uses a context-owned 720 × 500 CSS viewport at device scale factor two with CSS zoom one; it is an approximation, not certification of native browser zoom, screen-reader behavior or full WCAG conformance. Tall overview/dialog captures use viewport images to avoid compositor raster seams.

The three-run example above is the original TS-CHAT-003 requirement. TS-CHAT-003A needs one successful relevant administrator suite and one tutor suite, including temporary `429`/`503` authority failure followed by real successful same-session recovery. Controlled React tests cover timeout, network, confirmed-denial, retry and stale-response cases without unrelated notification/load testing.

| Symptom | Action |
| --- | --- |
| Create action missing | Check current adult/verified/enabled eligibility through an existing authorised workflow; role alone is insufficient |
| Concealed room | Confirm you own a tutor room; another tutor's and platform rooms are not manageable here |
| Room suspended | Use only the safe presentation; the tutor cannot bypass platform suspension |
| Version conflict | Preserve your draft, review the latest configuration and deliberately reload |
| Capacity rejected | Include your compulsory owner slot and current active memberships |
| Expiry rejected | Enter a real future UTC timestamp and check the intended DST conversion |
| Old form denied after account change | Open a new form under the intended current session |
| Retry limited | Honour the actual Retry-After deadline with the same request UUID; do not clear budgets |

General room discovery, invitations, membership approval, live group chat, notifications and video teaching are not delivered by this ticket. Room ownership never grants unrelated direct-message permission.
