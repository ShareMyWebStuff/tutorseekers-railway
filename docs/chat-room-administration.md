# Chat room administration

## Member management dashboard (TS-CHAT-015A/B/C)

**Manage members** on an authorised room management page opens `/admin/chat-rooms/[roomId]/members`. The dashboard provides permitted member search, status/role filters, bounded pagination and membership details, plus currently authorised removal, restriction, banning, reinstatement and independent posting-mute actions. Reasons and confirmation are required; filtered counts exclude concealed members, and administrative metadata access does not grant conversation bodies or private settings. See the [combined member-management guide](chat-room-member-management.md) for authority, action layers and deployment requirements, and the [015D handover](ts-chat-015d-handover.md) for current qualification. The [015A handover](ts-chat-015a-handover.md) retains its original read-only delivery evidence.

## Message reports (TS-CHAT-014)

**Manage chat rooms → Review message reports** opens `/admin/chat-rooms/reports`; **Review case** opens `/admin/chat-rooms/reports/[caseId]`. The protected queue offers status, category, priority, room and date-order filters, bounded pagination and a separate outstanding-case count. It does not include message bodies, identifying report explanations or reporter identities, and is independent of ordinary message unread counts.

**Inspect reported message** requires a reason and records an audit before returning one authorised target and bounded protected activity. **Older investigation activity** is another audited request, retaining at most 90 deduplicated inspected entries in this tab. **Inspect reporter details** is a separate administrator-only, reasoned inspection. Administrative role alone never grants conversation history or neighbouring messages, and an investigator cannot review a case concerning their own message or report. Safeguarding cases use platform-only review; current authority is checked on every operation.

Permitted decisions use the observed case revision and a deliberate confirmation; removal, restoration, escalation and reopening require reasons. A conflict refreshes metadata without automatically repeating the decision. Session/account uncertainty, permission withdrawal, realtime disconnection and hidden/background presentation clear protected evidence; fresh metadata never automatically reopens it. No protected content is persisted in browser storage or server-rendered props.

Before enabling writes, apply migration 031 and reviewed grants, deploy compatible readers across web and realtime, then set `CHAT_ROOM_MODERATION_ENABLED=true`. Retain immutable originals, cases and audits during rollback, and keep compatible removal filtering active even with the gate disabled. See the [moderation guide](chat-room-moderation.md) for the authority model, rollout and retention limitations.

TS-CHAT-002 adds administrator management of platform and tutor-owned rooms. Apply every pending migration before starting the web application. The administrative interface manages configuration and lifecycle metadata; chat participation, public room navigation and full message/member moderation belong to later tickets.

TS-CHAT-007 adds **Membership requests** and **Invitations** to authorised active room details. Administrators can review bounded applications, approve subject to current applicant/owner eligibility and capacity, confirm a decline, and inspect/revoke pending invitations. Approval requires the member's existing request; an invitation requires explicit recipient acceptance. Safe recipient search uses current authorised direct-messaging relationships and does not give administrators arbitrary account-directory access. No email/contact data or room message content is displayed. Suspension/expiry/blocks/restrictions prevent admission. See the [workflow guide](chat-rooms.md#room-invitations-and-membership-approval-ts-chat-007) and [current handover](ts-chat-007-handover.md) for local instructions, migration 023 and actual validation.

## Access and navigation

Sign in through `/account` using an account provisioned through the existing [administrator grant procedure](../README.md#account-roles). Open **Dashboard → Administration → Manage chat rooms**. The management routes are:

| Route | Purpose |
| --- | --- |
| `/admin/chat-rooms` | Statistics, search, filters and room results |
| `/admin/chat-rooms/new` | Create a platform-owned room |
| `/admin/chat-rooms/[roomId]` | Configuration, availability, membership totals and audit history |
| `/admin/chat-rooms/[roomId]/edit` | Edit permitted configuration |

Ordinary student, tutor and parent/guardian accounts receive no administration dashboard entry. A verified tutor has no automatic administrator authority. Signed-out page requests follow the existing account sign-in flow. Each protected page and operation independently checks the current Better Auth session and current database authority, including account suspension, session revocation and role removal. A previously opened tab does not establish continuing authority.

Mutation requests also require a same-origin request and a session-bound administration scope. A scope issued to one signed-in administrator cannot authorize another session. This protects retained forms during account switching; current authority is still checked for every operation. Administrator responses use private, noncached delivery.

TS-CHAT-003 shares presentation, strict transport/form helpers and the session-boundary primitive with [tutor management](tutor-room-management.md). Administrator and tutor scopes, current role/ownership checks, creation-request records and rate budgets remain separate. Same-session revalidation preserves safe mounted input; account/scope changes conceal the previous protected form before fresh navigation. These shared-code changes require current administrator regression evidence in the TS-CHAT-003 handover.

TS-CHAT-003A distinguishes confirmed access loss from temporary authority-check failure. A `429`, server error, network failure or ten-second timeout conceals the existing form and makes it inert while retaining its values, original expected version, creation request ID and document scope in React memory. An accessible message and **Retry access check** action explain recovery; automatic retries use bounded backoff and honour Retry-After. No form data is persisted to browser storage. Only a successful current-session/authority check with the original scope restores the same form. Confirmed `401`/`403`, ownership/access loss, role revocation, sign-out or changed account clears protected state. A concurrent saved change still produces a conflict after recovery.

Confirmation dialogs rendered through portals follow the same concealment fence: they close while authority is unavailable, cannot confirm a mutation, and do not return focus into a concealed form. A healthy background check preserves an open dialog and focus. Same-room server refreshes do not replace an unsaved administrator form's original version or creation UUID.

## Create a platform room

Choose **Create room**, complete the configuration, and select **Save as draft**. Draft is the default. **Create and publish** requires deliberate confirmation. Successful creation opens the new room's management page. Retry protection uses a durable request UUID scoped to the authenticated creator: the same request and payload return the original result without another room or logical creation audit. An identical retry may return its original room after that room's expiry has passed; it does not reactivate it. A genuinely new request with a past expiry is rejected. Room names themselves are not globally unique.

| Field | Rule |
| --- | --- |
| Room name | Required, 3–100 meaningful Unicode characters |
| Description | Optional, at most 2,000 Unicode characters |
| Subject / Education level | Optional, at most 100 Unicode characters each |
| Visibility | Public, approval required or private |
| Audience | Eligible adults, verified adult tutors, adult students, or adult parents and guardians |
| Posting permissions | All eligible active members or moderators only for platform rooms |
| Maximum members | Central domain limit; platform default 500, maximum 10,000 |
| Room rules | Optional plain text, at most 5,000 Unicode characters |
| Expiry date and time (UTC) | Optional, valid future UTC timestamp |

The server assigns platform ownership and records the authenticated creator. Ownership, tutor identity and arbitrary account/authority properties are not accepted from the form. Unsupported supervised groups cannot be activated. Validation messages preserve valid input and are announced accessibly. Validation failure never silently changes draft intent to publication.

An expiry is explicitly entered in UTC. Convert the intended local time to UTC before entering it, checking daylight-saving boundaries. An invalid or past timestamp is rejected. Expired rooms remain available for administrator oversight but cannot be improperly reactivated.

Shared UTC controls support seconds and milliseconds. Leaving an existing expiry untouched preserves its exact authoritative fractional timestamp, including database microseconds, while unrelated settings change.

## Visibility and safeguarding

**Public** permits discovery by currently eligible members. **Approval required** permits eligible discovery but requires admission. **Private** excludes the room from ordinary discovery even after publication. Changing visibility does not enrol anyone or grant historical-message access.

Audience requirements remain independent of room visibility, membership and administrator status. Tutors' Lounge must use **Verified adult tutors**. Unknown-age, under-18, restricted or otherwise ineligible accounts do not gain access through this screen. Unsupported supervised education groups remain deferred. Individual blocking, durable restriction authority, voluntary-departure controls and draft admission corrections from TS-CHAT-001A remain authoritative.

## Overview, search and pagination

Summary cards describe the complete authorised room dataset, independent of the current filters. The result count/page describes the selected dataset. Membership counts represent **active memberships**, not online users.

Submit the search form to search room name, subject, education level and safe tutor display name. Filters cover ownership, status, visibility, audience and effective availability. **Clear filters** restores the initial list. Search, filters and sorting are preserved in URL search parameters. Search values are parameterised and sort options are allowlisted.

Available sorting is most recently updated, newest, oldest, name A–Z and name Z–A. Keyset pagination uses deterministic secondary ordering, including when names or timestamps match. Pages are bounded to 25 results. A cursor from a different filter/sort dataset is discarded. Malformed cursors, unsupported values and excessive search lengths receive safe validation errors.

Stored status and effective availability are separate. For example, an active tutor room can remain unavailable because its owner no longer meets verification or account requirements. Administrator oversight includes private, draft, archived, suspended, expired and owner-unavailable rooms.

## Editing, capacity and concurrent administrators

Choose **Edit room** from management. Configuration changes preserve the room identifier, ownership, original creator/time, memberships, message sequence and history. Capacity cannot be reduced below the current active membership total; the domain enforces this in the same transaction as concurrent admissions.

Changes that broaden privacy, audience or posting permissions, reduce capacity, or introduce a near-term expiry require additional confirmation. Review the consequence before choosing **Apply changes**. Current room/member permissions are recalculated against the resulting configuration.

Every edit and lifecycle mutation carries the room version observed by the form. If another administrator changes the room first, the stale operation fails with a conflict. Unsaved form values remain available. Review the latest settings and deliberately reload before resubmitting; stale changes are never automatically retried.

## Lifecycle controls

The canonical domain state machine determines the actions shown and accepted by the server. Same-state no-ops do not add duplicate audit events. All actions require the expected room version and deliberate confirmation.

| Current status | Permitted administrator destinations |
| --- | --- |
| Draft | Active (publish), archived, suspended |
| Active | Locked, archived, suspended |
| Locked | Active (unlock), archived, suspended |
| Archived | Active (restore), suspended |
| Suspended | Draft, active, locked |

**Lock** retains permitted history reading for existing eligible members and disables sending and new membership. **Unlock** rechecks current eligibility, expiry and configuration. **Suspend** denies ordinary room access pending administrator review. A tutor cannot override platform suspension. **Restore** requires an explicit permitted destination and retains independent member restrictions. An expired room or an ineligible tutor owner cannot be reactivated by restoration. **Archive** removes ordinary discovery and closes sending and membership while retaining records under current access permissions. There is no permanent room deletion action.

A suspended room has no **Archive room** action. Direct HTTP, repository and SQL attempts to archive it are rejected; rejected attempts do not change history access or add an audit. Explicitly restore it to an allowed state before ordinary archival. Restoration to active or locked still requires an eligible owner, supported audience and valid expiry; safe draft recovery remains available where canonical policy permits. Ordinary authorised archived-room history remains readable.

## Tutor oversight and administrative activity

Tutor-owned rooms clearly identify ownership and current owner eligibility. Administrators can inspect permitted configuration, safe owner/creator display names, membership totals and administrative activity, and perform authorised configuration/lifecycle corrections. They cannot transfer ownership, assign themselves as tutor, convert ownership type or bypass tutor verification.

The activity history is paginated, displays meaningful descriptions and UK dates, and handles deleted actors with a safe fallback. Mutations and their audits commit in one transaction; an audit failure rolls back the corresponding change. Administrative projections exclude message bodies, personal read positions, credentials and private email addresses. Opening management does not enrol an administrator or grant message-history access.

New creation audits record the authoritative initial `draft` or `active` status. They display **Room created as draft** or **Room created and published**. Historic creation entries without this metadata retain **Room created**; their original status is never inferred from the room's current state. Immediate publication uses the single creation event, while a later draft publication remains **Room published**. Retry deduplication and strict audit metadata validation remain in place.

## Database and local setup

Migration `019_chat_room_administrator_requests.sql` is additive. It supplies durable administrator creation-request persistence and a separate administrator rate-limit table, with 120 reads and 30 writes per account per minute. These budgets are independent of private messaging limits. Both tables revoke PUBLIC access and add no realtime or worker grants. Earlier migrations remain unchanged. Apply migration 018's permission corrections before using this interface, then all subsequent pending migrations:

The current application also requires additive `021_chat_room_lifecycle_and_audit_corrections.sql`, which corrects existing lifecycle/audit guards without new tables, columns or grants. Review potential historic suspension-to-archive cases with the [read-only diagnostic](chat-rooms.md#historic-suspension-diagnostic); do not change their status automatically.

```sh
npm run db:migrate
npm run dev
```

Use the [guarded chat development fixtures](chat-rooms.md) only against the explicitly approved local development database. Do not reset an existing developer database or automatically grant real accounts administrator access. Production rooms are created deliberately through the reviewed administration workflow, never by migrations.

For a new community rollout, create these rooms as drafts, review rules and safeguarding settings, then publish individually:

| Room | Recommended initial visibility | Audience |
| --- | --- | --- |
| General Chat | Public | Eligible adults |
| Mathematics | Public | Eligible adults |
| Science | Public | Eligible adults |
| English | Public | Eligible adults |
| Exam Preparation | Public | Eligible adults |
| Tutors' Lounge | Public to eligible discovery | Verified adult tutors |

Use **All eligible active members** posting unless a reviewed moderation plan requires **Moderators only**. The initial configuration does not create memberships or imply that a moderation team has been assigned. Tutors' Lounge's audience independently limits discovery and participation to verified eligible adult tutors. Choose approval required or private only when the separate admission workflow is available and its consequences have been reviewed.

## Testing and manual verification

Build the application, reserve a fresh loopback listener, and configure an isolated disposable database named `tutorseekers_chat_test` through `CHAT_TEST_DATABASE_URL`. The administrator browser fixture refuses ordinary `DATABASE_URL`, production, Railway and non-loopback connections. It creates and removes a nonce-owned schema and starts its own production Next.js process.

```powershell
# Supply the private disposable URL in this process; never paste credentials into logs.
$env:CHAT_TEST_DATABASE_URL = '<private loopback disposable PostgreSQL URL>'
$env:CHAT_ADMIN_BROWSER_WEB_URL = 'http://127.0.0.1:3100'
# Compile the isolated realtime origin; do not inherit the normal development service.
$env:NEXT_PUBLIC_REALTIME_URL = 'http://127.0.0.1:3101'
# Optional installed Chromium/Edge path:
# $env:CHAT_ADMIN_BROWSER_EXECUTABLE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
npm run build
$env:CHAT_ADMIN_BROWSER_SCREENSHOTS = 'dist/chat-admin-browser/run-1/screenshots'
npm run chat:test:admin
$env:CHAT_ADMIN_BROWSER_SCREENSHOTS = 'dist/chat-admin-browser/run-2/screenshots'
npm run chat:test:admin
$env:CHAT_ADMIN_BROWSER_SCREENSHOTS = 'dist/chat-admin-browser/run-3/screenshots'
npm run chat:test:admin
```

Each invocation uses fresh fictional accounts, sessions, schema and auth secret. The browser suite covers scenarios A–O with real Better Auth sessions, the actual application and PostgreSQL. It retains signed-in contexts to bound authentication requests; only a real authentication `429` and its retry header can trigger a bounded authentication delay. No realtime or notification worker is started, and inherited external email/push delivery is disabled. Additional private messaging/realtime regression suites use their established fake-provider fixtures.

For focused TS-CHAT-003A validation, one successful current administrator suite and one tutor suite are sufficient. New recovery scenarios inject only temporary authority failures, then require a real successful authority response, retained form/creation identity and a stale-version conflict after an independent save. The suspended-room scenario also rejects a direct archival request. The earlier consecutive-run instructions describe TS-CHAT-002/003 evidence requirements, not a new requirement to repeat unrelated suites for this correction.

The chat fixtures also honour an actually observed signed-out `get-session` 429 deadline before at most three blank-account-page retries. They neither repeat successful sign-in nor change global account-readiness behavior, budgets or private-feature tests.

Screenshots default to ignored `dist/chat-admin-browser/screenshots/`. Set `CHAT_ADMIN_BROWSER_SCREENSHOTS` to a distinct named directory below this workspace's `dist/` for each recorded run, as shown above, to preserve consecutive-run evidence. Paths outside that evidence directory are rejected. The fourteen required review states and responsive captures are named explicitly. Root execution logs and the [handover](ts-chat-002-handover.md) record actual results; this guide alone is not a passing test report.

Manually verify administrator dashboard entry; direct denied access for all ordinary roles; draft creation, refresh and publication; private publication; edit validation and conflicts in two sessions; lock, suspend, archive and restoration; preservation of independent restrictions; search and pagination; owner-unavailable wording; keyboard dialog focus/return; and absence of message/read state. Review desktop, tablet and mobile at 320, 375, 768, 1024, 1440 and 1920px, including long names, 200% zoom and error states.

## Troubleshooting and operational boundaries

| Symptom | Action |
| --- | --- |
| Administration entry missing | Confirm the current account's server-side role and suspension state using the existing account workflow; sign in again if appropriate |
| Protected request denied after account switching | Open a current management page under the intended session; do not reuse a scope/form from another account |
| Stale room conflict | Preserve your draft, review the latest configuration and deliberately reload before applying changes |
| Restore/unlock unavailable | Review expiry, current tutor eligibility, supported audience and the canonical lifecycle destinations |
| Capacity rejected | Inspect the current active membership total and choose a permitted limit |
| Invalid UTC expiry | Use a real future UTC date/time and verify the intended daylight-saving conversion |
| Browser sign-in limited | Honour the returned retry deadline and use a fresh owned fixture run; do not disable production rate limits |
| Safe database/service error | Confirm pending migrations and connectivity; inspect private server diagnostics without exposing SQL errors to administrators |

Full participation, member navigation, message moderation and live room occupancy are outside this ticket. Administrator metadata access does not supply any of those capabilities. Representative synthetic query measurements, regression results and outstanding limitations must be reviewed in the handover before a deployment or TS-CHAT-003 readiness decision.
