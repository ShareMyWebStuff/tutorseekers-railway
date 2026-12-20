# TS-CHAT-015C — Temporary and indefinite room posting mutes

## Scope and delivery

This extends the existing member detail dialog and conversation workspace, without changing membership restrictions, personal notification preferences or private messaging. TS-CHAT-015D qualification is not included. Continue `feature/ts-chat-015-member-management`, existing draft PR #10, based on `feature/ts-chat-014-message-moderation` at `ea276ca26b706cb28677c487c5f041351f0e6fca`. The fetched clean baseline was `91baf9764267644f3489f94b84c7b7b5ae351a50`, with no subsequent preflight commits. No branch/PR creation, base change, merge, force push or production deployment is included. Final commit, matching remote/PR head and exact-head Actions results are recorded in the PR and delivery report.

## Architecture and permissions

Canonical Better Auth actors, `resolveRoomModerationAuthority`, room/account/identity transaction locks, approved display names, protected member references, workflow tokens, B reason validation, private HTTP controls and protected operation receipts are reused. Posting moderation has its own canonical permission decision; dashboard inspection does not grant mutation authority.

| Actor | Posting moderation |
| --- | --- |
| Platform administrator | Applicable platform authority; own-layer application/extension and permitted individual lower-layer revocation; compulsory owner protected |
| Eligible tutor owner | Eligible ordinary members and moderator memberships in their own active room; own-layer application/extension and permitted lower clears; cannot override administrator layers |
| Current room moderator | Eligible ordinary members in their active authorised room; own layer only; no peers, owner, self or higher-layer override |
| Ordinary/former/ineligible manager | No posting mutation; former/ineligible managers cannot inspect protected management metadata |

Every mutation rechecks current actor/session, room, target and hierarchy under canonical locks. Owner removal/transfer, account-wide sanctions and role-management workflows remain excluded. A posting-muted moderator retains their existing room-management powers where otherwise eligible.

## Migration, storage and expiry

Additive migration **033_chat_room_posting_mutes.sql** introduces `chat_room_posting_mute`, with a composite room/protected-identity/authority primary key: at most three current authority slots per target. It preserves imposing authority independently of subsequent demotion/retirement. Versioned slots retain revocation metadata; immutable protected receipts preserve previous operations and reasons. No historical migration is edited.

The partial effective index on `(roomId, identityId)` includes expiry, authority and version where `revokedAt IS NULL`; the primary key also supports exact identity/layer lookup. Effective status uses one sampled PostgreSQL clock and set-based queries. Active means unrevoked and `expiresAt IS NULL OR expiresAt > database_time`; equality is expired. Approved durations are 300, 900, 3,600, 28,800, 86,400 and 604,800 seconds, plus indefinite. Clients submit only an allowlisted option; PostgreSQL calculates expiry. No expiry worker, cleanup dependency or per-mute server timer is needed.

All effective layers must expire or be explicitly cleared. Any indefinite layer makes effective expiry indefinite; otherwise the latest effective expiry wins. Applying or extending changes only the acting manager's authority slot. Higher managers can revoke an applicable lower layer, or impose their own layer. Extensions must actually extend; replacement cannot silently shorten an active mute. Every change uses an explicit reason/confirmation and optimistic mute-version/revision checks.

Enforcement binds room and protected identity, surviving voluntary departure, rejoin, removal, reinstatement and role changes. Membership remains active and consumes capacity while only posting-muted. Mutes do not change generation, continuous admission, history boundaries, read cursors, notification preferences, messages or reports. Administrative requests separately bind the current admission/generation/member version; an old dialog cannot act on a new admission. Stronger membership, room, account and safeguarding restrictions always prevail.

## Message and typing enforcement

All group message creation uses the existing canonical transaction and posting decision. A fresh effective database mute is checked before a new insert under the common room lock. The additive early message INSERT guard also covers older web/internal SQL paths and direct inserts. Mute writes make a physical no-op room-tuple update, preserving configuration/version/timestamps/sequence and keeping configuration notifications quiet; this forces older repeatable-read send snapshots to serialize rather than overlook a committed mute. Read-committed decisions use fresh state. A send preceding the mute may remain committed; a new send cannot cross a previously committed mute decision.

Previously committed identical submissions retain safe acknowledgements without another insert or notification, subject to current ordinary access, posting-mode/admission and original request fences. Uncommitted retries are rejected. Removed messages return the existing safe tombstone, never the original removed body. The web wrapper preserves its established posting-denial error contract; generic database failures remain distinct.

The new minimal internal PostgreSQL notification is version 1 `chat.room.posting_changed`, carrying only exact room/account routing and existing envelope fields. Compatible listeners synchronously fence old positive queries and target typing publication, then refresh current permission through the existing authenticated connection and browser access-change signal. Reading, occupancy, eligible incoming messages, unread and notification authority remain intact. Muted viewers may still see permitted peer typing. No new browser event, Socket.IO connection, broker, per-event typing query or full-room subscription replacement is added. Existing global permission-expiry scheduling handles finite mute renewal; shutdown releases its resources.

## API, audit and client behaviour

`GET/POST /api/chat-rooms/[roomId]/members/manage/[memberRef]/posting-mutes` reuse existing origin, JSON/size/read-deadline, Better Auth scope, workflow read/write limits and private no-store controls. Opaque capabilities bind intended action, actor/session/current authority, room, target, generation, continuous admission, member version, restriction revision and all persisted mute-slot versions. Current target accounts are locked and rechecked. No raw caller identity/authority or expiry timestamp is accepted.

The same transaction updates the selected slot, writes the applicable canonical audit and appends a protected B operation receipt containing historical authority, reason/notes, duration, exact database expiry, previous/resulting effective state, operation reference and actual audit IDs. Migration 033 extends B actions while retaining the stricter old membership-action conditions. Identical completed operations return the receipt only while their target admission and exact layer result remain current; changed requests or stale state conflict. A failure in either required audit or receipt rolls back the mute and pending notifications. Natural expiry is timestamp-derived and does not invent audit events.

Other requires notes; all notes are bounded to 2,000 Unicode code points. Safeguarding reason selection remains administrator-only. Protected notes/reasons and imposing identities are excluded from ordinary participant payloads, generic audit metadata, browser messages and application logs. Managers receive only permitted current layer metadata, capabilities and a higher-layer existence indicator; no notes inspection endpoint is added.

Manager controls cover mute, review, extension and individual unmute, including mobile/keyboard confirmation and preserved search/filter/pagination. Lists add one bounded status query for the selected page, without N+1 requests. `CHAT_ROOM_POSTING_MUTES_ENABLED=true` enables management controls only after rollout prerequisites; enforcement never depends on this flag.

Participants receive only effective availability, expiry and authenticated server timing. The workspace announces changes accessibly, preserves reading/scroll/drafts, disables sending/keyboard creation/retries and withdraws outgoing typing. It never submits a draft or publishes typing on recovery. One client expiry timer uses server-relative timing and schedules at most one bounded follow-up; it always obtains fresh authority and never grants posting merely because a client clock reaches expiry. Old callbacks cannot affect a replacement timer. Focus, visibility, network and existing socket recovery recheck current state; unavailable checks retain safe disabled recovery. Stronger access loss retains the existing protected-state clearing.

## Deployment and rollback

1. Keep `CHAT_ROOM_POSTING_MUTES_ENABLED` off.
2. Apply 033 and reviewed grants. The new realtime readiness probes require its table/trigger; no new posting notification is produced until mute DML occurs.
3. Deploy and drain **all** compatible realtime listeners, then compatible web/message writers and manager handlers. Verify each applicable creation pathway enforces posting mutes before enabling controls.
4. Enable controls only after readiness and grants are verified. No production rollout is performed by this ticket.

All message-serving web writers and realtime permission readers need `SELECT (roomId, identityId, expiresAt, revokedAt)` on the mute table. Management writers additionally need full mute-row SELECT/INSERT/UPDATE, existing protected B receipt SELECT/INSERT and safe canonical audit-reference access. The physical tuple fence also requires management writers to have **UPDATE (`nextMessageSequence`) on `chat_room`**; a B-only principal with configuration-column updates is insufficient. This does not change the sequence value. Retain the existing narrowly granted room lock and function execution conventions. Realtime must **not** gain reason, imposing-identity or receipt-note access. Example minimum decision grant after substituting established roles:

```sql
GRANT SELECT ("roomId", "identityId", "expiresAt", "revokedAt")
  ON chat_room_posting_mute TO application_web_role, application_realtime_role;
GRANT UPDATE ("nextMessageSequence") ON chat_room TO application_management_role;
```

Grant no DELETE/TRUNCATE on mute state or mutation privileges on append-only audit/receipts. Existing non-message INSERT-only room writers do not need new audit SELECT grants. Restricted writer and realtime integration tests verify both successful operation and explicit protected-column denials.

Older strict realtime listeners ignore the new internal event and are unsafe once posting writes are enabled. Disabling controls does not revoke already imposed mutes. Rollback must retain 033, persisted mute/receipt evidence, database message guard and compatible decision readers; do not roll back active enforcement to an incompatible binary. Evidence retention/purge policy remains a separate product/security decision.

## Focused measurements

Five warmups and twenty first-page samples per cohort on Windows/Node 24.10, Xeon W-2135, 12 logical CPUs; owned PostgreSQL/PostGIS limited to two CPUs/1 GiB:

| Members | Median | p95 | Maximum | Statements/read |
| ---: | ---: | ---: | ---: | ---: |
| 25 | 19.162 ms | 21.307 ms | 24.021 ms | 15 |
| 100 | 19.608 ms | 21.699 ms | 21.825 ms | 15 |
| 500 | 32.381 ms | 33.386 ms | 34.240 ms | 15 |
| 1,000 | 47.270 ms | 60.575 ms | 60.615 ms | 15 |

All passed the unchanged local <200 ms p95 and bounded-query assertions. The existing A path was 14 statements; enabled C adds exactly one batched status lookup, independent of membership count. Actual 1,000-member plans: listing 0.632 ms planning/29.079 ms execution; mute batch 0.166/0.216 ms. PostgreSQL chose one sequential scan of 250 fixture mute rows plus a hash join, rather than the available partial index; no planner settings were forced. The index definition and predicate compatibility are confirmed. These focused samples establish neither production capacity nor sustained performance; larger/selective and multi-room qualification belongs to D. Raw plans remain ignored under `dist/ts-chat-015c/`.

## Validation and retained development failures

| Validation | Recorded result |
| --- | --- |
| New domain units and retained canonical permission units | 8 new and 55 retained PASS; final own-slot permission correction repeated only the affected 8 |
| Posting management API plus retained A/B APIs | 28/28 PASS, including 7 new records |
| Participant message API plus retained moderation API | 34/34 PASS, including the new safe effective-status projection |
| Posting client/reconciler, member React and participant React | 16/16, 10/10 and final 14/14 PASS; 21 new records across these files after the two viewport regressions |
| Focused realtime authority/dispatch/typing regressions | 58/58 PASS, including 7 new posting records and zero-starvation retained 1,000-viewer workloads |
| Occupancy/typing-progress/unread regressions | 163/163 PASS; final viewport correction additionally qualified 71/71 visibility/divider/unread UI and 14/14 participant React |
| Final posting/messaging/migration PostgreSQL group | 53/53 PASS, 30.364 s; later complete posting suite with dedicated manager principal: 28/28 PASS, 11.631 s |
| PostgreSQL room subscription/occupancy/typing | 31/31 PASS, 9.507 s; actual sockets, narrow grants and protected-column denials |
| Notification/consent/invalidation PostgreSQL | 49 records passed in the first mixed command; its one native timing failure and isolated passing repeat are retained below |
| Focused listing measurement | 1/1 PASS, 25.422 s; four cohorts, bounded statements and actual plans |
| `npm run lint` | PASS, clean, 40.467 s; final changed-file lint also passed |
| `npm run chat:typecheck` | PASS, final 18.402 s after all fixture/type-guard changes |
| `npm run realtime:typecheck` | PASS, production and test configurations |
| `npm run realtime:client:typecheck` | PASS, final 12.461 s |
| `npm run chat:check:locale` | PASS, explicitly isolated UTF8/en_US.utf8 database |
| `npm run build` | PASS, final 13.570 s after viewport correction |
| Complete `npm run chat:test:member-management` | **19/19 PASS**, 18 functional scenarios plus parent, Chrome 157.0.8103.79 via the existing executable override; **68.331 s Node / 68.777 s wrapper**, natural exit 0, `final-member-management-browser-7-chrome` |
| Final whitespace/status and disposable environment cleanup | PASS: intended changes reviewed and whitespace checked; independent read-only audit found zero fixture/other user schemas, other client backends, temporary roles or unexpected databases. Only the owned container/anonymous volume/private config were removed; five pre-existing containers and four protected volumes remained, and all three reserved ports rebound. Clean committed status/remote verification are recorded at delivery. |

The first combined UI execution passed 59/60 and exposed an actual stale expiry callback overwriting a replacement timer handle. Epoch validation now precedes touching that handle; the unchanged cleanup assertion passes. The focused client suite subsequently passed 16/16, member React 10/10 and participant React 12/12. Nineteen of those records were new before the later viewport regression described in the final browser results.

The initial new PostgreSQL execution passed 26/26 before later constraint tightening and the additional simultaneous extension/revocation case. The subsequent mixed command recorded 146 records, 138 passes and eight failures, including failed parents. Existing canonical message-denial mapping had changed; the web wrapper now maps only the two known posting policy denials back to its original API contract. New negative predicates continue rejecting generic database failures. Exact migration inventories now include protected B receipts and C state/functions; the restricted writer receives only the four required new decision columns, with new protected-column denial assertions. The final affected command passes 53/53, including all 27 new action records, retained message submission and migration/grant cases. Passing authority/foundations/B/tutor records from the earlier command are retained as individual successes, without relabelling that whole mixed command a pass.

The first build rejected a redundant `runtime = 'nodejs'` route export under the installed Cache Components configuration. Removing it followed the installed migration guide; the corrected production build passed in 25.385 seconds, followed by the final post-viewport build in 13.570 seconds. Final fixture typechecks also found that an optional-chain assertion did not narrow a captured header from `string | undefined`; an equivalent explicit string guard now satisfies both typechecks. No browser assertion or application behaviour changed, and no dependency/configuration upgrade was introduced.

A four-file PostgreSQL regression command passed 49 records and failed its native 30-second reconciliation test's existing one-second maximum-delay assertion while build/browser work overlapped it. The failing exact maximum was not retained by that assertion, and concurrent load is not asserted as its proven cause. Only the failed native test was repeated in isolation, with the original thresholds unchanged: 1/1 passed, 30.007 seconds of input, 590/600 required deliveries during input, zero starved tabs, 831.270 ms maximum required delay, 423.241 ms settling and zero retained resources. This is a controlled passing result, not evidence that the overlapping execution passed.

The first complete browser attempt passed thirteen retained functional scenarios before the new posting journey failed its reading-position assertion (13/15 records passed, including the failed child and parent). Focused React tests independently reproduced two actual defects: an uncaptured authoritative permission/expiry refresh scrolled from 80 to 3,000, and a 40-pixel container reflow moved an article's relative anchor from -80 to -120. Initial positioning now happens once; later uncaptured permission revisions preserve the viewport, and captured anchors use history-relative coordinates. Both unchanged regressions went RED to GREEN, followed by all 14 participant React and 71 retained visibility/divider/unread UI records. The exact first browser before/after positions were not retained, so no single proven cause is assigned to its original jump.

The second complete browser attempt again passed thirteen retained functional scenarios and then passed the new strict raw-scroll and relative-article assertions. Its direct-message probe returned 409 because the test observed only `/messages`, while the actual controller reads through `/messages/reconcile`; the required session/admission context was absent. The observer now captures the actual authenticated reconciliation context and requires a successful current GET before retaining the exact forbidden POST 403 assertion. No permission or failure assertion was weakened. The fixture also explicitly marks its initial history read through the existing UI before the separate viewport measurement, avoiding independent legitimate divider movement. These unsuccessful executions remain retained; no three-consecutive-pass requirement is introduced.

The third complete attempt passed the temporary/two-tab/direct-API and extension/expiry journeys, then failed while the indefinitely muted participant's refreshed page showed temporary access recovery (15/17 records passed, 71.367 s Node). That original authentication response was not retained, so its precise cause is not claimed. Authentication failures are now recorded as bounded status/retry-deadline diagnostics; refresh can retry at most twice, only after an observed 429 and its validated server deadline. No quota is reset or increased and successful writes are never repeated.

The fourth, fifth and sixth complete Edge attempts passed all posting journeys and moderator withdrawal, then failed the retained account-switch case because its old management renderer crashed while the other page performed an observed account-readiness 429/10-second retry (17/19 records passed, 65.956, 72.126 and 70.499 s Node). Running outside the process sandbox did not prevent the crash. A crash is not counted as a passing browser assertion. A separate real account-switch probe passed 1/1 in 13.407 s, with all twenty observed auth responses 200 and zero crashes/errors. A normal-quota saturation probe and five-context/seven-page cohort probe also passed, including actual 429/10-second recovery; peak aggregate browser working set was about 1.2 GB, without a growing JavaScript/DOM loop. None establishes the full-run cause. The first short probe stopped on a probe-only exact button locator before any switch; the corrected locator retained the privacy assertions.

A sharing-enabled probe using a stronger supported one-second realtime session interval reproduced an Edge crash 5.7 seconds after sign-out, before member login. Its last successful DOM sample already had zero dialogs/member rows/protected names, a 16.56 MB JavaScript heap and no recorded JavaScript error or growth loop. Changing consent and interval together does not establish causality. An optional diagnostic CDP call after the crash stalled until the probe deadline; all fixture resources subsequently closed and both ports were independently rebound. No product authentication, quota or security assertion was changed on the basis of that probe.

**Final browser qualification uses the already installed Chrome 157**, selected through the fixture's pre-existing `CHAT_MEMBER_MANAGEMENT_BROWSER_EXECUTABLE` override. The entire suite passed 19/19, including all fifteen requested posting journeys combined into three scenarios, all retained A/B journeys, actual account switching, persisted state and the same 429/10-second account-readiness recovery. There were zero browser exceptions, renderer crashes and web error chunks; browser/web/realtime/schema cleanup succeeded with natural process exit 0. Raw scroll remained 80 and the same article's viewport offset remained 32 through the posting update. Two captured authentication 429 responses supplied ten-second deadlines; the existing readiness helper logged its actual bounded retry. The separate explicit session-GET/reload retry counter was zero, so that new fallback was not claimed as exercised. All thresholds/assertions remained enabled; no engine was installed/upgraded and no quota was reset/raised. The default Edge 159 full-suite compatibility failure remains unresolved for D; this is not a claim of cross-browser qualification.

The passing Chrome execution ran outside the agent process sandbox, as did an unsuccessful Edge execution; sandbox causality is therefore not established. The existing executable override used on this Windows host was:

```powershell
$env:CHAT_MEMBER_MANAGEMENT_BROWSER_EXECUTABLE = 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
npm run chat:test:member-management
```

The normal reserved-loopback/disposable-database fixture settings remain required. Raw logs, screenshots, bounded diagnostics and cleanup evidence are ignored under `dist/ts-chat-015c/`. No further local database or browser command is run after the final independent cleanup audit.

| Acceptance requirements | Focused evidence |
| --- | --- |
| 1–18: authority, protected targets, sessions and all durations | New posting API/domain units and PostgreSQL action suite |
| 19–25: exact boundary, revocation, extension, restart, obsolete callbacks | Deterministic expiry/reconciler units, real controlled PostgreSQL timestamps and native browser recovery |
| 26–32: independent layers and historical authority | Posting authority units and actual PostgreSQL layering/demotion cases |
| 33–42: send guards, retries, ordering, reading and independent scope | Canonical/API/direct SQL PostgreSQL checks, removed-message replay, actual repeatable-read race and retained permission/foundations cases |
| 43–55: typing/occupancy, incoming/unread/preferences, tabs, drafts, reconnect and cleanup | New realtime tests, real room Socket.IO/database tests, retained unread visibility/divider/progress tests and focused browser journeys |
| 56–60: evidence, idempotency, stale versions and concurrent operations | Protected receipt linkage, duplicate operations, simultaneous extension/revocation and both mandatory evidence rollback cases |

Counts include parent records and overlap command families, not unique scenario totals. No unrelated full local regression, full platform benchmark, extended load test or three-consecutive-browser requirement is introduced. Existing GitHub Actions checks remain enabled; new action and lightweight query coverage are added.

## Remaining limitations and TS-CHAT-015D

Protected note inspection/history and evidence retention policy remain operational concerns. The existing optional realtime-disabled mode cannot provide immediate remote permission notifications to a continuously focused tab; every attempted send is still enforced by canonical PostgreSQL guards and request/focus/reconnection checks. Human screen-reader qualification and production-scale capacity are not claimed. No automatic membership-ban expiry, personal notification change or role/ownership workflow is included.

The installed **Edge 159.0.4402.55** still reproducibly crashes a retained management renderer during the complete suite's account-switch path. Its cause and relationship to application changes remain unproven. Chrome 157.0.8103.79 passed the entire unchanged suite; that does not qualify Edge or establish a general environment-only cause. Retain this compatibility issue for D rather than treating a crashed tab as a passing security assertion.

TS-CHAT-015D must perform wider integration/regression, sustained multi-room performance, deployment compatibility and operational qualification. The local `.next` artifact uses the isolated test realtime origin; rebuild with the intended `NEXT_PUBLIC_REALTIME_URL` before normal local use or deployment. Normal environment configuration and development accounts/databases are untouched.
