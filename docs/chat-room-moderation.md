# Group message reporting and moderation

TS-CHAT-020's [member-facing message search](ts-chat-020-handover.md) excludes
removed originals before pagination, independently of the moderation write gate.
Realtime removal withdraws retained previews and cancels potentially stale work;
restoration becomes visible through a new explicit authorised search. Search
never exposes case evidence, report explanations, safeguarding notes or broader
investigator access. Context selection rechecks the same current visibility.

TS-CHAT-019 adds optional [send-time content and spam controls](ts-chat-019-handover.md).
Confirmed rejections create no message, sequence, report, investigation or delivery.
Report intake, evidence review, safeguarding and moderator decisions retain their
existing policies; content controls do not scan report explanations or review notes.

TS-CHAT-014 adds reporting and case-scoped moderation to group chat. It does not add account bans, member sanctions, message editing, external safeguarding referrals, group push or email notifications. Existing room participation, bilateral blocking, history boundaries and private messaging remain separate authorities.

## Reporting

An eligible incoming message has a keyboard-accessible actions menu and **Report message** dialog. The dialog shows its currently authorised preview, room and timestamp. It requires explicit submission, limits additional information to 2,000 characters, and requires that information for Other. Text is rendered as plain text. Opening/submitting a report does not block its author or advance the read cursor. Automatic reading pauses while the reporting controls are open. Recoverable failures retain the draft only in the same authorised account and room; confirmed access loss clears it.

A 409 admission/revision conflict retains the category and explanation and instructs the reporter to reopen the conversation to check current access; it never resubmits or navigates automatically. Confirmed 401/403/404 denial clears those fields and the retry payload, and that mounted report owner stays denied even if a later generic connection/authentication recovery occurs.

Categories are harassment/bullying, abusive/offensive language, hate/discrimination, sexual/inappropriate content, child safeguarding, grooming/inappropriate contact, threats, spam, scams, personal information, dangerous/harmful content, and other. The server checks the exact room/message, current session, admission, history, bilateral blocking, own-message exclusion and current safeguarding participation policy. It loads evidence from the immutable original, never from supplied preview/author/role fields. Inaccessible targets receive generic errors.

Reports have account-scoped idempotency keys and one active report per reporter/message. The same accepted request can be retried without another report or intake allowance. Changed ordinary active duplicates conflict. A new safeguarding upgrade preserves the prior record and protects the entire case. Independent accepted reports after resolution reopen the permanent case and record an audit action.

The first protected report promotes the case's primary category, including when an ordinary case was already manually escalated. Later protected reports preserve that first protected primary. Queue category filters match any associated immutable report category, including prior inactive reports, so safeguarding intake is not lost behind an earlier ordinary category. All filtering still applies current case authority before counts or rows are returned.

Default intake budgets are five new ordinary reports per ten minutes and twenty per hour. A separate safeguarding lane allows ten per ten minutes and forty per hour, so ordinary intake cannot exhaust safeguarding intake. Trusted environment settings `CHAT_REPORT_ORDINARY_TEN_MINUTE_LIMIT`, `CHAT_REPORT_ORDINARY_HOURLY_LIMIT`, `CHAT_REPORT_SAFEGUARDING_TEN_MINUTE_LIMIT` and `CHAT_REPORT_SAFEGUARDING_HOURLY_LIMIT` accept integers 1–10,000. Duplicate/idempotency checks precede these budgets. Independent bounded HTTP read/write allowances and `Retry-After` protect the API.

## Investigators and authority

Room investigators use `/chat-rooms/[roomId]/moderation`; administrators use `/admin/chat-rooms/reports`. Queues support authorised room, status, category, priority and date filters, counts and account/session/filter-bound cursor pagination. Pages contain at most 25 cases. Investigator suggestions are bounded to 50; assignment independently validates the exact requested identity.

The UI's room-filter labels come from the current case page. Other authorised rooms remain accessible through their room-scoped route or explicit `roomId` query; no complete room directory is downloaded for this control.

| Actor | Ordinary cases | Protected cases | Removal/restoration |
| --- | --- | --- | --- |
| Ordinary member | Report visible incoming messages; no queue | Submit eligible report; no queue | None |
| Room moderator | Current authorised room/history; eligible ordinary member targets | None | Cannot act on peer moderators, owners, administrators or higher historical decisions |
| Tutor owner | Ordinary cases in own currently authorised rooms; eligible member/moderator targets | None | Cannot override administrators or a higher historical decision |
| Platform administrator | Specific authorised cases across rooms | Specific authorised protected cases | Subject to conflicts, current session, revision and retained historical authority |

The original author and **every reporter on the case** are excluded from investigating, assignment and decisions, including administrators. Current administrator authors and captured historical author authority remain protected from lower investigators. Lower investigators must still satisfy current room/read/history/block rules. Administrator case access does not confer ordinary room history or membership.

Cases progress through Open, Under review, Resolved—removed, Resolved—no action, Escalated and Closed—duplicate. Actions are assignment, start review, protected note, escalation, removal, restoration, resolution, same-room duplicate consolidation and justified reopening. Decisions require a current revision and explicit idempotency key; stale/concurrent conflicting decisions fail. Reasons are required for substantive decisions and inspections. Duplicate cycles are rejected; original reports and audits remain available.

Restoration requires authority at least as high as the original removal and the case's retained decision floor. A case closed as a duplicate must be explicitly reopened before restoration; its closed state offers no Restore action. Protected removals require an administrator. Decision floors survive restoration, no-action resolution, role demotion and actor retirement. A lower actor cannot re-remove an administrator-restored message or reopen an administrator no-action decision. Restoration changes the visibility state, preserves the original removal/audits and never changes the original message or read cursor.

## Safeguarding and confidential evidence

Sexual/inappropriate content, child safeguarding and grooming are conservatively protected, high-priority categories. Protection is sticky for the entire permanent case and all associated reports. Escalation also permanently protects a case, clears lower assignment and withdraws lower metadata/evidence access. New protected cases and subsequent protected activity contribute nothing to lower queues or counts. Ordinary→protected transitions issue a generic withdrawal only to investigators currently eligible under the former ordinary-case policy; no historical-view ledger is kept. No category, case identifier, count or evidence is sent in that signal.

Reporter acknowledgements contain only their receipt, timestamp and idempotent status. Queues and ordinary case GETs expose no original body, reporter identity/explanation, internal note or free-text reason. Report-submission actor labels/authority are masked to prevent reporter inference. Administrators obtain reporter identities/explanations through a separate explicit audited POST; room owners/moderators never receive them.

Original evidence and protected investigation text require an explicit reasoned `POST .../cases/[caseId]/inspect`. Current identity/session/authority and case revision are checked again. Its immutable inspection audit must insert and the transaction must commit before the response is returned; audit failure discloses nothing. Evidence is limited to that one case/message. Activity pages are bounded to 30 and every additional page repeats the audited inspection. Reporter-detail pages are bounded to 50 with the same independent inspection controls. Inspection itself emits no realtime event.

Protected browser state stays in memory. Logout/account switch, session/realtime uncertainty, confirmed withdrawal, hidden/blur/pagehide and permission loss conceal evidence; late ignored-abort responses cannot repopulate it. No evidence is placed in local/session storage, server component props, prefetch output or realtime frames. The UI gives honest urgent-assistance guidance without promising immediate human review. No automated external contact, AI assessment or legal-compliance claim is made.

A security reset clears queue, detail, evidence and reporter state. Ordinary metadata hints preserve safe running requests and already-authorised immutable evidence, with one coalesced follow-up. Recovery loads metadata only; viewing evidence again requires another explicit audited inspection. Investigation remains suspended while realtime is disconnected, and manual Refresh cannot bypass that fence.

## Storage and transactions

Apply additive migration **031_chat_room_message_moderation.sql** after 030. It adds:

- `chat_room_moderation_case`: one permanent case per original message; sticky protection, assignment, lifecycle, revision, author snapshot and decision floor.
- `chat_room_message_report`: protected reporter references, categories, explanations, active uniqueness and request fingerprints.
- `chat_room_moderation_action`: append-only protected audit/notes, actor reference, historical authority, previous/resulting state, UTC time, reason code and correlation/idempotency identifiers.
- `chat_room_message_moderation`: separate removed/restored state, monotone per-message revision and change sequence, immutable audit provenance and authority floors.
- `chat_room_moderation_rate_limit`: bounded per-account intake windows and separate lanes.

Composite original-message foreign keys, indexed target/queue/conflict lookups and trigger guards enforce integrity. Migration 017's original-message update/delete prohibitions remain intact. No body is copied to another evidence table; no message sequence is renumbered. Message removal/restoration, case/report changes, immutable action and transactional PostgreSQL invalidation commit together. The existing transaction lock order fences actor session, role, owner, room, membership and block changes. Rollback publishes no successful action event.

Case operations also pin the original author's current account through the same sorted transaction lock set. The bounded case prelookup obtains that account alongside the room in one statement. An author promotion therefore waits for an authorised inspection to commit, or takes effect before the next authority check; it cannot cross an already-loaded inspection and allow a lower investigator to return evidence under the new administrator role. Retired authors retain their captured authority floor.

## Ordinary message visibility and unread state

Canonical history, bounded older/newer pages, reconciliation, retained-ID authority checks and idempotent send replay all use the current moderation projection. Removed originals become `This message has been removed by a moderator.` only after the original room/history/block checks. Displayed authors are generic on placeholders. An author retry compares the submitted body inside SQL without returning the original removed body.

Authority/reconciliation responses include replacement message projections; an allowed ID alone cannot keep an old body. The browser applies monotone per-message revisions to retained history, own-message acknowledgements and held HTTP pages. A late older page cannot undo either a removal or a newer canonical restoration. The finite response cohort is fenced on revision-map overflow; retained history and revision state remain bounded. Normal moderation updates preserve unrelated history, draft and scroll.

Removed peers are excluded from global/list/room unread counts, first-unread selection, prefix claims and automatic read evidence. Meaningful reading can cross a removed-message sequence gap. Removal/restoration invalidates a previously captured mark-all snapshot only when a peer target was visible to that caller; hidden moderation activity changes no caller-visible stamp. Opaque stamps never disclose a room-global moderation counter. A restoration contributes unread only beyond the existing cursor. Cursors never rewind.

Summary/list queries materialise only the caller's relevant removed-message IDs and use an uncorrelated anti-set lookup, avoiding a repeated removal scan for every unread message. Both identifiers are non-null primary keys, preserving exact exclusion semantics. Single-message and read-prefix checks retain indexed state lookups. Queue counts similarly use narrow authorised native keys; summary formatting and assignee hydration happen only after selecting the bounded page in the same statement.

## Realtime and notifications

The existing PostgreSQL listener carries validated metadata-only internal `chat.room.message_moderated` and `chat.moderation.case_changed` events. A newly accepted report also transactionally publishes `chat.moderation.investigator_withdrawn {userId}` to retire that reporter's previously open investigation state; an idempotent retry publishes no extra withdrawal. The restricted realtime role cannot read original message bodies, report information, protected notes or categories. Current connected sessions, canonical read/history/block policy and exact admission fences determine recipients in bounded set-based queries.

`chat:room-message-moderated` contains only version, room/subscription/message identifiers, revision and removed flag. It is independent of admission, occupancy and typing generations. Message publications finish safe running work with bounded coalesced follow-ups; confirmed account/session/membership/room/message changes fence obsolete routing before delivery. Investigator routing also fences original-author account/role and room-membership changes. An original author promoted to administrator or peer moderator withdraws existing lower investigation metadata; this withdrawal-only policy never authorises evidence. Protected queue signals are generic `chat:moderation-changed {version:1,reset}` delivered to exact currently valid sessions; security withdrawal clears held evidence, whereas ordinary updates preserve safe in-flight progress. Listener loss/reconnect and bounded overflow recover through authoritative reconciliation. Content recovery yields across finite subscribed-source batches and does not retire legitimate typing activity.

Each publication finishes all bounded content-recipient slices before querying investigation metadata, so a large audit history cannot hold those message updates behind it. Investigation SQL materialises relevant case candidates, uses an indexed previous-inspection lookup and bounds author-authority withdrawals to one policy witness per connected viewer. A multi-device audience lease uses the latest connected session expiry, capped at 30 seconds and applicable room expiry; delivery still independently rejects each expired or revoked socket. Moderation also enters the existing message-ID unread batch, producing one current audience query and one unread hint per eligible viewer for a coalesced burst.

An opaque FIFO job follows each pending or running message across coalesced publication passes. Its BigInt revision floor is the maximum of observed PostgreSQL signals and trusted returned SQL projections: an already-current projection can finish the running pass, while older projections remain obsolete. Account, owner, session, membership, room, protection, expiry, health and shutdown fences remain independent. A separate notified high-water retains SQL-ahead coverage until the matching PostgreSQL signal arrives, without a quiet-period delay.

The shared production delivery context records coverage for the actual current view object, its semantic admission epoch and message revision only after routing succeeds. A replacement subscription, new socket/session or refreshed authority epoch remains independently eligible; an unchanged covered view avoids a duplicate follow-up frame. Notification contribution withdrawal still runs even when room routing sends nothing. The benchmark uses this same context with controlled stable view/session objects, separating callback attempts from actual published frames. This is active-job coverage, not a permanent account/view matrix or transport-event replay ledger.

At the default capacity, opaque jobs are bounded to 544 and receipt cells to 65,536. Weak view keys do not retain retired views; conservative cell accounting remains charged until job retirement rather than relying on garbage collection. Genuine capacity overload uses existing authoritative recovery. Recovery, retirement and shutdown clear jobs and receipts; a retired or cleared context cannot restore them through a reentrant callback.

Removal suppresses pending new-message work for its exact target. Restored or ever-moderated originals cannot be replayed as fresh notifications. A private `chat:notification-withdrawn` is sent only to sessions known to have received that message's alert. Browser cards/handoff buffers subtract the known contribution without restarting deadlines, replaying sound, or dropping unrelated messages/rooms. A scalar cohort in the existing bounded deduplication receipt identifies later contributions without another identifier cache; it also prevents an older expired card's withdrawal changing a newer card in the same room. Repeated withdrawals are idempotent. Numeric wording becomes generic after deduplication uncertainty; loss of both contribution proofs withdraws only the affected aggregate. Read state is independent.

Bounds include 512 pending moderation keys, 32 messages/query, 1,000 connected users/slice, 10,000 session IDs/query and yielded emission chunks of at most 50. Notification authority retains at most 4,096 user/room records and 128 target/session contributions each; per-room overflow withdraws that affected aggregate. Client contribution history is bounded to 128 and withdrawal tombstones to 1,024. Shutdown clears timers, pending/follow-up work, indexes, sockets and database resources. Exact measured evidence and overload limits belong in [the handover](ts-chat-014-handover.md).

An active publication retains at most 512 distinct security-fence keys. The first distinct overflow requests the existing authoritative recovery once, including when session-only invalidations leave no pending publication keys. Repeated keys consume no extra fence capacity; an already-invalidated pass coalesces further session signals. The abandoned authority snapshot cannot emit stale routing.

The investigator client retains one metadata request, one pending follow-up, one fixed 100ms timer and one protected operation, with a 12-second HTTP deadline. Inspected activity uses 30-action pages and at most 90 deduplicated retained actions. Ordinary history retains at most 200 messages and 20 own acknowledgements under its combined trim, with 512 per-message revision fences.

## Deployment, grants and rollback

1. Apply migration 031 using the migration principal; preserve originals, evidence and migration history. Grant the web principal required new table operations and sequence USAGE. Do not grant original-message UPDATE/DELETE or audit UPDATE/DELETE.
2. Keep **`CHAT_ROOM_MODERATION_ENABLED` disabled** (default). Deploy compatible visibility-enforcing web readers, send-replay/reconciliation endpoints, clients and realtime consumers everywhere. Drain/reload pre-031 browser clients before enabling moderation; an already downloaded older client does not implement the new retained-body fences. Reads always enforce existing removed state even while new moderation writes are disabled. The flag is an operator gate, not automatic proof of a completed fleet/client rollout.
3. Extend restricted realtime grants only to the required moderation state and audience-routing metadata. Readiness validates all six new triggers and exact required columns. Do not grant report information, protectedText, case category or original bodies to realtime.
4. Verify all serving retrieval paths, compatible consumer readiness and intended `NEXT_PUBLIC_REALTIME_URL` build configuration. Then explicitly enable moderation reporting/actions. Do not enable while an older reader can return removed originals.

For rollback, disable new moderation operations first and keep every serving reader compatible with the visibility state. Preserve additive tables, decisions, reporter references and audit history. An older pre-031 binary is unsafe once removals exist; disabling the flag alone does not make that binary a safe reader. No production deployment is performed by this ticket.

Retention/deletion periods, access-review processes, human safeguarding operations and legal obligations require separate product/security assessment. There is no automatic evidence purge. Account retirement unlinks personal account access while protected identity references and historical authority remain. This implementation cannot erase previously viewed content or copies outside the application.

## Administrator safeguarding dashboard

Choose **All reports**, then **Safeguarding** at
`/admin/chat-rooms/reports?view=safeguarding`. The default is protected cases in
open, under_review or escalated status, ordered by explicit urgent/high/normal
rank, oldest creation time and unique case ID. Protection uses the authoritative
sticky flag, including later reports and ordinary cases subsequently escalated.
Under-review cases remain outstanding; resolution/duplicate closure excludes them,
and reopening returns them. Deliberate resolved, duplicate and all-protected views
retain access to authorised history. Existing case details, assignments, notes,
reasoned inspections, decisions and append-only audit workflows are reused.

Cards count **all currently authorised outstanding protected cases within the room
scope**, independently of row status, assignment, priority, category and pagination.
Counts overlap. Card actions retain the room and apply their corresponding filter;
the matching list total is separate. Case age uses immutable case creation time at
the last server refresh, never time since protection/escalation or an SLA. Retired
assignee references remain assigned and display "Former investigator".

Canonical session/account checks and case conflict/author restrictions run before
aggregation. Non-admins, including room owners/moderators, cannot request this view
or summary through pages, APIs or repositories. One SQL statement materialises
permitted native keys, computes counts/oldest age, selects at most 26 keys and
hydrates the bounded page. Summary and rows share its database snapshot. Existing
indexes support the representative native plan; no schema/index migration or new
runtime grants are needed. This small-fixture evidence is not a capacity claim.

Existing encrypted cursors bind actor/session, view, room, normalized filters and
sort; priority pagination compares the full rank/time/ID tuple and retains anchor
revision checks. Filter application resets pagination. Draft edits do not change
existing next-page links. Stale anchors recover once to the first matching page.
This includes initial server rendering: only a verified, correctly scoped cursor
whose anchor changed or became unavailable qualifies. The fresh first-page read
repeats rate limiting and repository authority checks, retains validated filters,
removes the cursor from the URL and displays an accessible recovery notice through
initial client loading. There is no recursive retry. Invalid integrity/scope or
filters retain existing rejection behaviour; ordinary HTTP 400 is not a recovery
signal. The queue API retains HTTP 400/INVALID_INPUT and adds `retryFirstPage: true`
only for this verified stale-anchor outcome, without identifying its cause/anchor.
Ordinary administrator and authorised room queues use the same recovery; case
details and explicit investigation mutations are unaffected.
Case return links contain only validated filter fields on the fixed reports path,
without a cursor or arbitrary redirect destination.

The existing shared realtime connection supplies authorised generic invalidation;
focus/reconnect and manual refresh reconcile rows and cards. Generation ownership
fences late responses, while security resets, suspension, logout/account switches
clear the same queue object containing totals. No protected browser storage,
polling, new connection, implicit inspection or automatic mutation replay is added.
Offline/undeliverable hints require focus recovery or explicit refresh; this is not
an independent alerting or guaranteed-notification system. Administrator alerts,
reminders, SLAs and overdue workflows remain deferred to TS-CHAT-018.

`npm run chat:test:safeguarding` uses the existing guarded fictional-account
browser fixtures for desktop/mobile, review, resolution and reopening, filter return
context, non-admin denial and zero automatic inspections. Screenshots/logs stay in
ignored dist output. Focused unit/React and PostgreSQL tests cover filters, totals
beyond the first page, tied timestamps, cursor scope, privacy and request ownership.
No production data, permissions, feature flag or Railway setting is modified.

## Administrator alerts and case-age reminders (TS-CHAT-018)

The authenticated administrator navigation shows an outstanding protected workload
count, not an unread count. Opening investigations never clears it. Zero hides
only the numeric badge; unknown/unavailable state is never presented as zero.
The existing notification owner shares one summary controller across consumers,
uses the existing authenticated socket and generic moderation invalidations, and
reconciles on focus/reconnection or explicit refresh. No polling or new transport
is introduced. The optional room-scoped attention section has its own bounded
summary controller; list filters never redefine its room-wide totals.

`GET /api/chat-rooms/moderation/safeguarding` accepts only an optional `roomId`.
It repeats canonical session/account and administrator checks, rate limiting and
case access/conflict rules before one native aggregate statement. It returns exact
decimal counts, database `asOf`, the next future threshold and an opaque change
fingerprint. It hydrates no case/room names, evidence, reporter details or notes.
The fingerprint covers authorised protected case IDs/revisions (including resolved
history), so simultaneous creation/resolution with unchanged totals can still
produce accurate generic change awareness. It is an invalidation fingerprint,
not a durable delivery cursor or proof of a newly created investigation.

Alerts therefore say **Safeguarding investigations have changed** or that urgent
investigations require attention; they do not infer a new case from a count.
Initial loads establish a silent baseline. The dashboard always shows current
eligible conditions. Offline/inactive users reconcile when next eligible; there
is no guaranteed offline alert, inbox or external delivery.

### Reminder configuration and meaning

`SAFEGUARDING_REMINDERS_ENABLED` defaults to `false`. Explicit `true` requires all
three whole-minute settings in the inclusive range **1..525600**:

| Setting | Example development value | Condition |
| --- | --- | --- |
| `SAFEGUARDING_URGENT_UNASSIGNED_MINUTES` | 15 | Outstanding protected, urgent, unassigned |
| `SAFEGUARDING_HIGH_UNASSIGNED_MINUTES` | 60 | Outstanding protected, high, unassigned |
| `SAFEGUARDING_OUTSTANDING_MINUTES` | 1440 | Any outstanding protected case |

These are case-age reminders using immutable **case creation** and database time,
not elapsed continuous-unassigned time, time since protection/escalation, SLAs or
legal requirements. The schema lacks reliable continuous assignment/protection
timestamps; no historical values are invented. Notes never reset eligibility.
Newly protected old cases and reopened old cases can qualify immediately. Assignment
removes unassigned conditions but preserves the overall condition. Priority changes
select the corresponding age threshold. Resolved/duplicate cases never qualify.
Categories may overlap; `attention` counts each investigation once. Card actions
use validated server-side reminder filters, preserving room and other filters,
bounded pagination and cursor scope/revision checks.

Invalid enabled settings fail reminders safely with a sanitised configuration
status; investigation access and the ordinary outstanding badge remain available.
No production configuration is enabled automatically. See `.env.example`.

The server supplies only the earliest **future** applicable threshold. A controller
has one cancellable deadline/debounce/retry timer, one current request and one
coalesced follow-up, with two automatic failure retries respecting Retry-After.
Timers use relative server timestamps and a monotonic browser clock, not the device
wall clock for eligibility. The same already-attempted deadline cannot loop.
Existing authentication expiry guards have their separate bounded security timer.
Manual refresh remains available after automatic recovery is exhausted.

TS-CHAT-018A: accepted summary reconciliations advance an internal eligibility
revision when the authorised case fingerprint/reminder categories change or a
scheduled threshold has been processed successfully. The active reminder-filtered
queue observes this revision after its initial baseline and reconciles the same
applied query, including room, other filters and cursor. Initial loads and asOf-only
refreshes do not duplicate queue reads. An older in-flight queue response cannot
restore obsolete empty rows; one coalesced follow-up honours existing Retry-After
and stale-cursor recovery. Scope/owner changes retire the previous binding.

TS-CHAT-018B: a temporary failure before the first accepted summary retains one
owner-scoped initial recovery requirement, including after automatic retry
exhaustion. The first successful recovery advances the eligibility revision while
remaining a silent notification baseline. A reminder queue bound during that
failure consumes the revision through the same bounded reconciliation path; an
earlier in-flight response cannot restore stale rows. Ordinary first success and
queues mounted after recovery establish their baseline without an extra read.

Notification kinds (activity, urgent, reminder) define validity independently of
translated text. Every successful summary withdraws invalid alerts before applying
presentation throttles/deduplication; an urgent card cannot survive a zero urgent
count. Every HTTP 429, including the last exhausted retry, extends the monotonic
cooldown independently of the two-retry budget. Manual refresh requests coalesce
until that deadline; a new manual budget starts only when its request is eligible.
Same-owner suspension/security recovery preserves the cooldown; owner replacement
discards it. Cancelled timer generations cannot revive retired work.

### Notification ownership and confidentiality

Within a mounted account/session owner, a single opaque baseline and one visible
card bound memory. Duplicate invalidations, subscriptions, Strict Mode and unchanged
reconciliation do not replay alerts. Related changes coalesce, with a ten-second
presentation throttle (an empty-to-active workload or urgency upgrade may break
that throttle). Dismissal retires in-flight presentation. The existing account
Web Locks/BroadcastChannel coordinator chooses one foreground presenting tab and
retains bounded opaque claims for 60 seconds. Only the opaque change fingerprint
crosses that channel: no counts, case IDs or alert text. Reminder bursts sharing
the same case fingerprint can coalesce within that window. Without coordination
support, the badge/attention section works and supplementary alerts are suppressed.

Logout, owner/session replacement, uncertainty, expiry, security withdrawal,
disconnect, suspension and unmount clear counts/cards and cancel work. Generation
checks fence transports ignoring cancellation. Protected state is never persisted
in browser storage or public caches. Nothing automatically inspects evidence,
changes an investigation, marks it read, or replays a mutation.

CHAT-R31: client pagination notices retain progress wording during recovery, change
to completed wording after success, and clear on subsequent manual refresh/filter
application. Unrelated investigation success notices are preserved. Existing
server-side bounded recovery and its accessible notice remain intact.

No migrations, indexes, deployment manifest changes or realtime grants are required.
The summary uses existing native keys, access joins and indexes; aggregation cost
grows with authorised protected history, not evidence hydration. This ticket does
not qualify production-scale capacity. Run `npm run chat:test:safeguarding-alerts`
with the existing isolated fictional browser fixtures for the targeted alert,
reminder, lifecycle, desktop/mobile and account-concealment scenarios.

Email/push/SMS delivery, automatic assignment/resolution, legal deadlines and
TS-CHAT-019 content controls remain out of scope.

## Validation

`npm run chat:test:moderation` exercises the production web build, authenticated fictional personas, native Chromium and the actual realtime service against disposable PostgreSQL/PostGIS. `npm run chat:benchmark:moderation` measures production repositories, normal triggers, queue/detail/action latency, query plans, visibility density, concurrency and sustained connected publication. Large controlled recipients are distinguished from native rendering browsers. Existing unread/notifications benchmarks retain their independent thresholds.

Use the established isolated chat/live browser environment and pass `CHAT_ROOM_MODERATION_ENABLED=true` to that fixture's web process for reporting and action scenarios. The qualification wrapper records the exact command, owned test endpoints, build and relevant source hashes; the production flag remains disabled unless the rollout prerequisites above are satisfied.

See [TS-CHAT-014 handover](ts-chat-014-handover.md) for exact command results, three final browser executions, the 68-scenario map, measured targets, remaining limitations and cleanup evidence. Generated logs/screenshots/results stay under ignored `dist/` directories.

## Quoted originals

Removal and restoration use existing content-free moderation events, including
when the original is outside the retained history. Clients hide affected quotes
and selected composer previews immediately. Restoration needs a fresh authorised
projection and never restores an abandoned composer selection. Historical context,
own acknowledgements and late HTTP responses follow the same confidentiality
rules. No descendant body, author, reporting reason or extra public event is
published. See [TS-CHAT-021](ts-chat-021-handover.md).

## Mentions and removal

A structured mention stores a generic text marker. Moderation evidence, search
snippets, reply previews and copied plain text do not need a private mention
label. A removed message loses its mention projection and its contribution to
any private alert. Restoration does not replay notifications. Membership,
account and block changes trigger fresh permission checks. Moderation roles
confer no additional suggestion or mention privileges.
