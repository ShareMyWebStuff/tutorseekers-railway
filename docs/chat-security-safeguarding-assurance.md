# TS-CHAT-030 — Chat security and safeguarding assurance

## 1. Executive summary

A safeguarding report restricts the investigation immediately. It can leave the reported text in ordinary history. Removing the message is a separate, audited decision. An investigator should check both the case status and message status when making a safety decision. The regression suite now follows one message through these transitions across multiple projections, including rollback.

This is engineering evidence from fictional fixtures. It does not establish legal compliance, operational readiness, or the adequacy of human safeguarding decisions.

## 2. Scope

The review follows the [room contract](chat-rooms.md), [moderation rules](chat-room-moderation.md), [member management](chat-room-member-management.md), [notification policy](chat-room-notifications.md), [realtime guide](realtime.md) and [attachment operations](chat-attachment-operations.md). It covers directory through sign-out, tutor and platform rooms, participant and investigator visibility, message features, private file processing, retention and monitoring. Private messaging is relevant only to shared identity, blocking, transport and isolation. Production data, live delivery providers and external referrals are outside this exercise.

## 3. Baseline

PR [#24](https://github.com/ShareMyWebStuff/tutorseekers-railway/pull/24) was merged. The fetched `origin/main` and reviewed baseline were both `86b4f926eec83b32e365c02f43258003a7b85457`. The review branch is `feature/ts-chat-030-security-safeguarding-assurance`. Local environment edits are excluded. Evidence below refers to source paths at this revision plus the tests in this change.

## 4. Architecture

- Next.js pages and handlers under `src/app` and `src/app/api/chat-rooms` use the session-backed messaging actor. `src/lib/messaging` and `src/lib/chat-rooms/transactions.ts` establish identity, lock authoritative account, session, room and membership state and validate admission. Client role labels and room URLs confer no authority.
- In the following tables, **room** paths are relative to `src/lib/chat-rooms/`. `permissions.ts` and `shared/server/room-read-access-sql.ts` drive decisions before projection and pagination. Session-bound contexts, admission generations, history floors and revision checks protect stale work. PostgreSQL migrations 017 through 048 include immutable originals, revisioned changes and separate case, file and monitoring state.
- HTTP serves authorised message bodies and bounded pages. PostgreSQL events and the existing authenticated realtime connection carry scoped signals. `realtime/src` filters recipients. The controllers used by `src/components/chat-messages`, `src/components/chat-moderation` and `src/components/chat-notifications` conceal uncertain state, invalidate obsolete work and reconcile through authorised reads. No new production subscriptions, retry loops, storage reads, dependencies or queries were added.

## 5. Role and permission matrix

The gates below are cumulative. Each row assumes a current account and a valid session. Ordinary access requires an eligible adult, enabled messaging, the correct audience, no account ban or owner block, an eligible owner where applicable and an unexpired supported room. A verified tutor is required for tutor participation. Supervised participation and under-18 access are unsupported. The student fixtures are adults.

| Account or room relationship | Discover and join | Create and manage | Invite and approve | Read / post | Moderation and evidence |
| --- | --- | --- | --- | --- | --- |
| Student | Adults or adult students, subject to visibility | Neither | By room role | R / P after admission | Report as R, ordinary cases only if authorised |
| Parent or guardian | Adults or adult guardians | Neither | By room role | R / P on own admission | Same as student. No inherited access to another account |
| Verified tutor | Adults or verified tutors, plus own eligible room | Create tutor rooms, manage own within lifecycle | By room role | R / P | By room role |
| Tutor creator and owner | Own room, must retain ownership membership | Own eligible configuration and lifecycle | Active eligible room | R / P, owner exception to posting mode | Eligible ordinary cases and lower authority actions |
| Current moderator | As participating account | No owner powers | Active eligible room | R / P, including moderators-only | Lower targets within scope. Cannot investigate owner or peer moderators |
| Ordinary member | As participating account | None from membership | No | R / P | Report only |
| Platform administrator | Separate metadata oversight, no ordinary admission via admin role | Create platform rooms, manage rooms, suspend and restore | Subject to invitation rules | Neither from oversight | Scoped administration, eligible ordinary and protected investigations |
| Authorised investigator | No extra discovery or admission | No extra management | No extra invitation powers | No extra history | Current qualifying owner, moderator or admin. Protected cases and separate reporter inspection require eligible admin |
| Invited or pending | Scoped invitation or request, acceptance or approval required | None | No | Neither until admitted | None |
| Former member who left | Rediscover if eligible, rejoin under current rules | None from former role | No | Neither until fresh admission | None from old membership |
| Removed, restricted or room-banned | Restriction gate, no self-rejoin | None from prior membership | No | Neither | None from prior membership |
| Banned account or invalid session | Denied | Denied | Denied | Neither | Denied |

**R** requires current active membership, matching generation, readable room, admission floor and per-author visibility. **P** additionally requires an active room, permitted posting mode and no effective posting mute. Each feature also respects its own enablement flags.

| Operation | Additional decision | Source |
| --- | --- | --- |
| Read, search, open context, view a reply | R on each target including historical navigation | `message-repository.ts`, `search-repository.ts`, `reply-policy.ts` |
| Send, reply, mention | P, visible reply target, valid selected eligible mention recipients | `message-repository.ts`, `mentions.ts` |
| Edit | P, original author, eligible text, matching revision within time and count limits, no active report or protected freeze | `edits.ts` |
| Read occupancy / typing | Eligible visible subscription and viewer-specific projection. Only opted-in sources, with both required sharing consents for typing and P to publish typing | `shared/realtime`, `realtime/src` |
| React / save | Visible eligible target. Adding reactions needs P, deselection needs active room. Saving is private to the admitted reader | `reactions.ts`, `bookmarks.ts` |
| Pin | Ordinary control requires management and P. Separate active-room admin review has dedicated platform and case routes. Case pinning requires prior audited inspection | `pins.ts`, `moderation-repository.ts` |
| Upload / view files | Upload requires P and session-bound reservation. Delivery requires current R and visible published file, including for derivatives | `attachments/repository.ts` |
| Report / decide / inspect | Report a visible incoming target as R. Case conflict, rank, revision and separate inspection checks apply below | `moderation-policy.ts`, `moderation-repository.ts` |

## 6. Lifecycle matrix

| State or transition | Expected decision and recovery | Evidence |
| --- | --- | --- |
| Draft | Management only, no ordinary history, joins or activity | `permissions.ts`, chat-permissions, chat-admin-management |
| Active | Public discovery and join where space permits, approval by request, private invitation. Capacity does not displace existing members | chat-directory, chat-membership, chat-invitations |
| Locked / posting restricted | Locked permits R and occupancy, denies P and typing publication. In an active room a mute denies posting while retaining reading. Expiry restores only otherwise permitted posting | chat-posting-mutes, chat-occupancy-privacy, chat-typing-privacy |
| Archived | Admitted historical R only, no new admission, posting or live presence | chat-authority, chat-directory |
| Suspended / restored | Admin suspension denies participation. Only explicit admin restoration to draft, active or locked is permitted. Archival cannot bypass suspension. Recheck eligibility before use | chat-admin-management, chat-tutor-management, chat-lifecycle-audit-corrections |
| Platform / tutor | Platform rooms have administrative ownership. Tutor rooms depend on continuing owner eligibility. Owner cannot leave and abandon the room | chat-tutor-boundaries, chat-permissions |
| Leave / remove / rejoin | Invalidate old contexts and retained views. Leaving permits eligible fresh admission. Removal requires restriction clearance. Respect the new history start and unrelated rooms | chat-admission-integrity, chat-membership, assurance B |
| Authentication uncertainty / loss | Conceal protected content while checking. Retain recoverable unsent input only in its permitted scope. Denial, identity change or sign-out clears protected state. Reinspection is explicit | `chat-message-controller` and `chat-moderation-client`, `chat-safeguarding-browser`, assurance E and G |

## 7. Message visibility matrix

Read each column after R. A block with the owner excludes participation. A bilateral peer block filters that peer before pagination and aggregation. An author leaving or losing posting rights does not itself erase retained messages.

| Surface | Visible ordinary message | Protected case only | Removed message |
| --- | --- | --- | --- |
| Current and older history, navigation | Permitted current version | Text remains readable | Generic placeholder on retained rows, no body |
| Search | Permitted text and eligible file names | Text still searchable, file names excluded | No match |
| Reply previews and mentions | Visible permitted quote and recipient spans | Eligible text quote and spans remain | Quote unavailable, no removed spans |
| Pins, saved messages, reactions | Own or permitted projection | Retired or suppressed | Hidden |
| New edits | Author and edit policy | Frozen | Denied |
| Unread and notifications | Eligible unread, preference-filtered live contributions | Existing text eligibility continues | Exclude unread contribution, withdraw corresponding alert |
| Attachment cards and derivatives | Published and authorised | Concealed, evidence retained | Concealed |
| Case notes, reports and originals | Never supplied by ordinary history | Explicit investigator path only | Same inspection controls |

Restoration re-evaluates current visibility. It does not replay a send, restore retired placements or clear sticky protection. See `shared/server/room-message-visibility-sql.ts`, `shared/server/room-message-search-sql.ts`, `unread-sql.ts` in the room library and `realtime/src/notifications/room-group-store.ts`. New journey C checks the same target through each decision. Pagination, navigation and stale response checks also use dedicated feature tests.

## 8. Safeguarding workflow

The server checks exact message, revision, admission, blocking and author exclusion. Retries of the same submission are idempotent. A distinct reporter retains a separate record. Child safeguarding, grooming and sexual or inappropriate content route to high-priority protected review. Escalation also protects the case and withdraws lower authority. Assignment cannot override author or reporter conflicts, current authority, captured author rank or decision floors.

Outstanding counts and reminder summaries are separate from chat unread state. Eligible investigators can assign, start review, note, decide, resolve and reopen subject to action and revision guards. Metadata contains no evidence by default. Inspection requires a reason and committed audit. Reporter identity and explanation require a second administrator inspection. Withdrawal clears the interface and stale access is rejected.

## 9. Attachment protection

The reservation, quarantine, checksum, validation, scanning, bounded image conversion, metadata stripping, re-verification, publication and authorised delivery paths are separate. A successful monitor probe cannot approve a file. The worker must complete processing under a valid lease. An unpublished ready file is still unavailable for ordinary download.

- CHAT-R66 covers withdrawal with an open portal, delayed bytes and reconciliation. The protected image check follows original and download retention.
- CHAT-R67 preserves the original selected file through rate limiting. CHAT-R68 preserves plain text when attachments are disabled.
- CHAT-R69 keeps failed processing visible after retirement and physical cleanup. The aggregate monitor checks queue state and service readiness without fetching private files. The separate worker and test fixture verify object retention and deletion directly.

## 10. Audit and evidence

`chat_room_audit_event` records room, actor, type, database time, optional target and constrained metadata. Creation, status including suspension and restoration, membership and role transitions use transaction-scoped writes. Membership sanctions and posting restrictions carry authority and decision context in their respective records. Version and admission checks remain on the authoritative state.

`chat_room_moderation_action` records case, message, room, actor, authority, kind, reason code, timestamp and applicable report, status transition and correlation fields. Revision is checked on the case. The action table does not provide a full per-event revision snapshot. Protected notes and explanations belong to restricted records. An injected post-action constraint failure verifies rollback of the removal and audit together. Denied inspections must not create successful entries.

Independent file withdrawal has a state change and content invalidation in migration 047. The fixture performs that documented database transition. There is no separate operator decision UI or universal per-file actor/reason ledger evidenced by this test. No retention period was introduced.

## 11. Privacy and minimisation

Directory metadata, member references, projected history and search, mention targets, aggregate alerts and realtime signals are separate contracts. Session identifiers used internally for routing are excluded from participant payload checks. Tests use distinctive fictional markers to check for confidential explanations, notes, identity values and object paths. Explicit reporter inspection is deliberately separate from these projections.

Status output is structured and bounded. `scripts/chat-attachment-ci.ts` reports recognised failure categories and source locations. Keep test screenshots, diagnostics and service logs access-controlled even when fixtures are fictional. This is a review of the named paths and sampled outputs. It cannot establish the contents of every deployment log sink or client capture.

## 12. Automated coverage

Run `npm run chat:test:assurance` from the repository root with installed dependencies, local Docker Compose and Chromium as described in the attachment guide. It builds the app and realtime service, uses disposable PostGIS, MinIO and ClamAV and removes its Compose project. Allow the definition refresh when needed. Run separately from a development server or other build sharing the same output directory. For database-only work `npm run chat:test:assurance:db` requires the guarded local `tutorseekers_chat_test` database. The following references use file stems under `tests`, `tests/integration` or `tests/browser`, with the standard `.test.ts` suffix.

| Scenario | Actual exercise | Evidence |
| --- | --- | --- |
| A | Two members, edit, report and retry, protected summary, assignment, review, versions, separate reporter lookup, resolution and reopening | `chat-assurance` A/G, `chat-safeguarding-browser` |
| B | Owner removes one reader. Prior history, unread, pins and search fail, other room still usable. Exit from the displayed room clears cards | `chat-assurance` B, `chat-attachments-browser` |
| C | A mentioned participant replies, saves and reacts to a pinned target. Protection, failed removal, removal, stale inspection and restoration compare projections and audit | `chat-assurance` C, `chat-moderation-visibility` |
| D | Approved image, portal open, independent withdrawal, delayed response, protected case and retained bytes | `chat-attachments-browser`, `chat-attachments` |
| E | Session deletion and expiry, context replay under another identity, browser sign-out and reuse of one browser context | `chat-assurance` E, `chat-attachments-browser`, `chat-safeguarding-browser` |
| F | A loopback nonresponding scanner fails the status probe and real worker. Text still arrives. Normal probe recovery leaves the file queued until a successful worker retry | `attachment-operations`, `attachment-storage` |
| G | Investigator loses administrator authority. Metadata and both inspection routes deny access. The open evidence panel disappears and inspection history is checked | `chat-assurance` A/G, `chat-attachments-browser` |

### Traceability

PASS means the named checks ran for the stated scope. PARTIAL identifies a remaining gap. FAIL denotes observed behaviour contrary to a requirement. NOT VERIFIED denotes an unexecuted check. NOT APPLICABLE denotes a capability outside the supported model. GitHub results belong to the run associated with the final PR head. This document cannot attest to its own future commit.

| ID | Expected behaviour | Implementation | Automated evidence | Status and limit |
| --- | --- | --- | --- | --- |
| AC01 | Account, room and case authority remain distinct | `permissions.ts`, `moderation-policy.ts` | `chat-permissions`, `chat-authority` | PASS for supported roles. Separate investigator account type is NOT APPLICABLE |
| AC02 | Respect admission, loss, restrictions and restoration | `transactions.ts`, `member-management-repository.ts` | `chat-membership`, `chat-admission-integrity`, `chat-posting-mutes`, journey B | PASS for server decisions. Browser qualification below |
| AC03 | One submission, confidential protected case and alerts | `moderation-repository.ts`, `src/components/chat-notifications/safeguarding-alerts.tsx` | `chat-safeguarding`, `chat-safeguarding-browser`, A | PASS for intake and lifecycle. Human response outside scope |
| AC04 | Explicit reason, revision, correct investigator and auditable release | `moderation-policy.ts`, `moderation-repository.ts` | `chat-message-moderation`, A, C, G | PASS for exercised authority and evidence paths |
| AC05 | Retain only current permitted secondary views | `message-repository.ts`, `shared/server` | C, `chat-search`, `chat-replies`, `chat-mentions`, `chat-pins-protection`, `chat-reactions`, `chat-bookmarks`, `chat-edits` | PASS for tested transitions. No exhaustive feature permutation claim |
| AC06 | Recover without restoring stale state | `realtime/src`, `src/components/chat-messages` | `chat-moderation-realtime`, `chat-live-notifications`, `chat-message-reliability`, browser results below | PASS for controlled recovery, including 429 and 503 responses. See local rerun notes |
| AC07 | Plain text, spam, cooldown, edit and reply controls, file-only exception | `content-policy.ts`, `edits.ts`, `message-api.ts` | `chat-content-policy`, `chat-content-controls`, `chat-content-corrections`, `chat-edits`, `chat-replies`, `chat-attachments` | PASS for configured examples. No judgement of classification quality |
| AC08 | Private approved file lifecycle and retention | `attachments`, migrations 046–048 | D, F, `attachment-storage` | PASS on isolated services. Production storage NOT VERIFIED |
| AC09 | Keep R66–R69 regressions | Attachment controller, worker and monitor | `chat-attachments-recovery`, `chat-attachments-browser`, `attachment-operations` | PASS on isolated services. Production storage NOT VERIFIED |
| AC10 | Minimise role data and diagnostic output | `message-api.ts`, `moderation-api.ts`, `attachments/monitor.ts` | `chat-messages-api`, `chat-attachments-monitoring`, A–G | PASS for reviewed projections. External logging NOT VERIFIED |
| AC11 | Atomic decision and audit | Migrations 017, 031, `moderation-repository.ts` | `chat-lifecycle-audit-corrections`, `chat-member-management-actions`, A, C | PASS for existing events. Independent operator withdrawal ledger NOT APPLICABLE to current workflow |
| AC12 | Repeatable required journeys | `package.json`, `scripts/chat-attachment-ci.ts` | `chat:test:assurance` | PASS with no skipped tests |
| AC13 | Versioned evidence | This report | Git path and staged diff checks | PASS for report inclusion |
| AC14 | Findings and release limits explicit | Sections 15–18 | Manual review against results | PASS for reviewed scope |
| AC15, AC18 | All three jobs pass on final head | `.github/workflows/verify.yml` | PR checks bound to commit SHA | NOT VERIFIED at authoring. Verify the exact SHA against all three jobs before merge |
| AC16 | Isolated fixtures, no production access | `tests/chat-test-helpers.ts`, `tests/attachment-services.ts` | Loopback guards, test schema and Compose teardown | PASS for this exercise |
| AC17 | Preserve safeguards and existing checks | Diff review, unchanged production policies | Full unit run and focused regressions below | PASS for existing policy and regression assertions |

## 13. CI coverage

| Existing job | Coverage |
| --- | --- |
| application | Unit and policy tests, including the posting mute, stale generation and banned moderator matrix for all three participant roles. Lint, type checks and builds |
| database-and-smoke | Existing PostgreSQL suites plus four cross-feature journeys. Process errors propagate through pipefail and the TAP validator rejects missing, cancelled, skipped or incomplete results |
| attachment-security | Existing isolated storage, scanner, status and real-browser run, now including worker recovery, retained protected bytes and browser authority loss. The consolidated local wrapper adds the database journeys here only when requested locally |

No fourth job or duplicate full browser suite was added. The broader standalone browser suites remain local qualification checks.

## 14. Configuration and validation

Checked the package scripts, workflow, example key names, server flags and disposable fixture settings. The local service checks used loopback URLs, synthetic credentials, fictional accounts and disabled external notifications. The suite uses the existing scanner freshness checks and private test buckets. No changes to grants, migrations, role definitions, infrastructure or deployment configuration were required. Deployment-specific migration and preflight requalification was therefore not triggered by this change.

The normal message limit is 10,000 code points with meaningful input required unless supported attachments supply content. Link limits, configured phrase matching, scoped contact rules and burst/duplicate cooldowns depend on separate content and spam flags. Creation, replies and edits retain server checks and safe rejection feedback. Attachment upload and delivery switches are separate. Moderation, safeguarding reminders, replies, mentions, pins, reactions, bookmarks and editing remain subject to their own settings. Fixture enablement does not establish production enablement.

### Local execution evidence

| Command or focused group | Result |
| --- | --- |
| `npm test` | 3,593 passed, zero skipped |
| `npm run lint`, `chat:typecheck`, `messaging:typecheck`, `realtime:typecheck`, `realtime:client:typecheck`, `deploy:typecheck`, `perf:typecheck` | PASS |
| `npm run build` and `npm run realtime:build` | PASS |
| `npm run chat:test:assurance` including `chat:test:attachments:ci -- --assurance` | 11 passed, zero skipped. Four database journeys, four storage, two monitoring and one multi-step browser test. Compose removal completed |
| `npm run chat:test:assurance:db` | Four passed separately, including the case revision and rollback checks |
| `chat:test:attachments`, `chat:test:content` | PASS. These unit files also run under `npm test` |
| `chat:test:attachments:db`, `chat:test:content:db` and content corrections | 19, 11 and 2 passed |
| Authority, directory, admin/tutor management, boundaries, invitations, membership, admission and blocking | 197 passed |
| Moderation, visibility, realtime and safeguarding | 64 passed |
| Member management, actions, lifecycle audit and mutes | 68 passed |
| Occupancy, typing, unread, navigation, reconciliation, preferences and live notifications | 101 passed |
| Mentions, pins, reactions, edits, bookmarks, replies and search database suites | 12, 26, 22, 20, 19, 39 and 33 passed respectively |
| Standalone `chat:test:content:browser` | One passed |
| Standalone safeguarding, alerts, moderation and member management | 1, 1, 21 and 23 passed respectively. Includes suspension, restoration, session expiry, multiple tabs, held responses, reconnect and investigator withdrawal |

Run the script names above with `npm run`. The focused database groups use `node --import tsx --test --test-concurrency=1` on matching integration files. Together the existing database groups account for 633 passes. Do not sum overlapping runs. The first retry fixture attempted a prohibited queued-to-queued update. The guard rejected it. The final fixture advances the due time inside the worker's existing retry transition in the disposable schema. The alert suite initially timed out at a transient link and separately at the simulated rate-limit notice. A final separate alerts run passed with the original assertions. Both transient failures occurred during local qualification. The specific cause remains unconfirmed. Keep the standalone alerts check under observation. The moderation browser finished with zero sockets, zero transports and no listener.

The separate loopback database teardown checked three databases for zero leftover fixture schemas, temporary roles and clients. It removed the owned container, anonymous volume and temporary connection file, verified the ports were free and preserved five existing containers and four volumes.

## 15. Product decisions

- Confirm that allowing the text to remain readable during a protected investigation and permanently retiring secondary placements is the desired public experience. The tests preserve the existing distinction.
- Confirm retention, legal holds, access review and deletion procedures with safeguarding and privacy leads. Decide whether file withdrawal needs an operator workflow and separate actor and reason audit, and whether audits need per-action case revision snapshots.
- Assign human ownership of urgency thresholds, response times, escalation and out-of-hours cover. Supervised or minor access would require a separate product and safety review.

## 16. Production validation still required

No production checks were performed. Verify least-privilege roles, migration state, HTTPS and origin configuration, real storage isolation, scanner update reachability, worker capacity, queue alerts, restore drills, actual log retention and administrator access reviews in the approved deployment process. Confirm the supported realtime topology and validate reconnect behaviour with staging network limits. Use the [deployment checklist](chat-production-deployment.md).

## 17. Findings and residual risks

| ID / priority / status | Component and requirement | Observation and impact | Correction and regression |
| --- | --- | --- | --- |
| CHAT-R70 · P3 · corrected | Moderation browser B must compare the reading position across report submission | The single-message fixture could leave the action clipped when recording the baseline. Browser movement to reach it could fail the scroll assertion and prevent subsequent security checks | Position the history at its end before sampling. Preserve the original two-pixel tolerance, focus, submit and read-cursor checks. All 21 tests in the moderation run passed |
| CHAT-R71 · P3 · corrected | Member-management browser A and 015E2 must measure a rendered dashboard and subsequent filtered requests | The heading could appear before visible rows. A run counted zero instead of 25. Another observed two requests in the recovery window. Timing can obscure real failures | Wait for the first visible row before counting and before starting the detail experiment. Keep exact request, cooldown and row assertions. Capture filter timing on a count mismatch |

Even after successful automated checks, outages can delay review, disconnected clients cannot receive immediate signals, and access withdrawal cannot recall previously downloaded bytes. Real scanner updates and provider availability are external dependencies. The tests exercise controlled failures and recovery. They do not measure production latency, human response, backup completeness or legal retention.

## 18. Recommended release conditions

Require green application, database-and-smoke and attachment-security jobs on the exact PR head, reviewer confirmation of the matrices and closure or explicit disposition of unresolved findings. Retain the documented production checks, operational ownership and rollback gates. Keep this change in draft until review.
