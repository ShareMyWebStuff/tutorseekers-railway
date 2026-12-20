# TS-CHAT-015E — member-management accuracy and rate-limit recovery

Reviewed baseline: `800f7c77a8a0ee436ac2a710d7e4b809d1caf074`. Work continues on
`feature/ts-chat-015-member-management` and existing draft PR #10, whose base remains
`feature/ts-chat-014-message-moderation`. No migration, deployment, dependency,
API contract, permission rule or realtime infrastructure changes are included.

## CHAT-R24

`postingMuteLabel` described absence of a mute as “Allowed”. That statement could
contradict the independently enforced membership or room posting decision.
Desktop, mobile and detail fields now say **Posting mute**, with **No active mute**,
**Muted indefinitely**, or **Muted until {existing formatted date/time}**.
The review panel, individual layer wording and unmute confirmation describe only
the mute. A partial unmute says another posting mute remains. Existing authoritative
participant permission notices and posting enforcement are unchanged.

The dedicated presentation suite first failed 13/14 cases against the baseline
(the disabled-feature case already passed), then passed 14/14. The RED is retained
in the agent execution transcript (3.153s Node; no standalone raw file), and final
GREEN is included in both the saved focused and complete suite logs. It covers active,
banned, removed, restricted and former members; temporary/indefinite mutes;
all three presentation surfaces; disabled controls; real canonical locked and
moderator-only posting decisions; authoritative expiry refresh without polling;
and successful unmute wording while membership remains banned.

## CHAT-R25

`load()` previously returned during `retryAt` without retaining a recovery path.
Suspension erased its temporary error; resumed views could remain “loading” with
no request. Changing filters during a detail cooldown updated the query/URL but
left the previous page and capabilities visible.

The controller now owns one injected cancellable timeout and at most two automatic
list attempts per rate-limit episode. Repeated resume, refresh, filter and reset
events coalesce. The deadline retains the existing 1–300 second defensive bounds;
the transport's Retry-After parsing and its 60-second invalid/missing-header
fallback are unchanged. Nonfinite injected delays defensively use one second.
Later 429s extend the deadline; a rate-limit generation prevents an older successful
read from clearing that later deadline. Successful current reads reset the budget.
After exhaustion, only an eligible explicit **Refresh members** resets it.

Suspension cancels its timer, aborts reads/writes and conceals protected state,
while retaining deadline/budget for the same owner. Stop, denial, logout, unmount
and owner replacement cannot issue stale recovery requests. Callback generations,
request epochs, detail epochs, AbortControllers and mutation ownership checks remain.
Confirmed denial stays denied across later focus/visibility events.

Query changes immediately clear the prior page, counts, cursors, detail and action
capabilities, even during cooldown. Recovery reads only the latest accepted query.
The workspace derives applied pagination and URL state from that query, including
an asynchronous invalid-cursor fallback. A pending write cannot change the applied
query or URL. Loading text requires an actual request; scheduled/manual/waiting
states have distinct accessible explanations, including inside the detail dialog.

Automatic recovery calls only the list API, never moderation writes. Same-query
recoverable failures retain the confirmation, reason, detail and operation UUID;
even an additional recovery-read failure does not discard the form. A retry due
during an explicit pending mutation waits and drains its read recovery afterward.
Security/query transitions clear forms. A newly successful read observing changed
server authority or disabled posting mutes also clears incompatible retained
reviews; rotating opaque references alone does not discard a valid form.
Scheduler storage is constant: one timer, one deadline/budget, and the existing
bounded page/detail/form owners. There is no interval or per-member retry queue.

The original deterministic reproduction run recorded **19 failures / 1 pass**
before changing controller code. The final new controller suite has **30 cases**:
initial recovery; resume before/after deadline; event coalescing; latest search,
status, sorting and pagination; later deadlines; bounded retries/manual recovery;
cancelled queued callbacks; denial; late aborted responses; preserved forms;
cursor exhaustion; pending-write recovery; all three posting writes; and explicit
server authority/configuration changes. Six additional React cases exercise actual
DOM/URL/portal changes, temporary/loading/manual wording, account/room replacement,
cleanup and pending-mutation query safety.
These are 50 added top-level regression records (14 presentation, 30 controller,
6 React), included in the complete suite total rather than added again to it.

## Validation

Final source/test fingerprint and immutable command logs are retained locally in
ignored `dist/ts-chat-015e/`; credentials and generated artifacts are not committed.
Earlier successful checks were repeated only after additional source/test changes.
After the complete standard run, only browser-entry orchestration and this
documentation changed; neither belongs to its `tests/*.test.ts` execution graph.
Runtime and top-level unit tests stayed frozen, so that complete run was not repeated.

| Check | Result |
| --- | --- |
| Focused member-management, posting-mute, moderation and session regressions | 200/200; 0 failures, cancellations or skips |
| `npm run chat:typecheck` | PASS, including final source and added tests |
| `npm run realtime:client:typecheck` | PASS |
| `npm run lint` | PASS after final source changes; final browser entry additionally linted with its explicit path |
| `npm run build` | PASS; production Next.js build and TypeScript |
| `npm run chat:test:member-management` | 23/23 (22 scenarios plus parent), 0 failures/cancellations/skips; natural exit 0; 111.670s Node / 112.526s wrapper |
| `npm test` | 2,906/2,906; one complete final execution, natural exit 0; 204.374s Node |
| `git diff --check` | PASS; repeated for the final staged diff |

The focused command was `node --import tsx --test tests/chat-member-management*.test.ts tests/chat-posting-mute*.test.ts tests/chat-moderation*.test.ts tests/chat-directory-session*.test.ts`.
The final browser-only lint command was `npm run lint -- tests/browser/chat-member-management-browser.test.ts`.
The final chat typecheck includes that corrected browser entry. All final checks
report zero failures/skips; earlier failed reproductions/candidates remain below.

No tests were disabled, assertions weakened, retry quotas raised, dependencies
upgraded or arbitrary controller sleeps introduced. The broader 015D database,
load, soak, 1,000-account and cross-browser matrices were deliberately not repeated:
these changes affect frontend presentation and its bounded controller recovery.
Existing CI retains its independent database and smoke checks.

## Integration, cleanup and remaining limits

The focused browser run uses the installed Chrome executable and existing fixture,
production web build, canonical repositories, real authentication and the existing
realtime service. Three new journeys cover initial 429 automatic/coalesced recovery, detail
429 followed by a banned/search query with desktop/mobile/detail wording, and real
moderator demotion during cooldown. All original A–S journeys remain enabled.
Request counts and observed Retry-After timings are retained separately.
The final E1 observed exactly two reads (one controlled 429 and one successful
automatic list read); recovery started at **2019.928ms** against a **2000ms**
deadline despite three Refresh clicks. E2 observed only one replacement read,
at **2009.198ms**, using the latest `status=banned` and `search=Page Member 03`.
Rows, counts, pagination and actions were concealed during that filter cooldown.
Desktop, mobile and detail mute labels and real access revocation all passed.

Three initial E1 browser attempts failed test orchestration before the retained
journeys ran: a post-focus transient-alert wait (46.650s Node), unavailable native
tab-focus loss in this headless session (53.946s), and an execution context destroyed
on focus (27.099s). Each reported 2 failed TAP records including the parent, with
cleanup complete and zero application errors/crashes. Reading the existing
`DirectorySessionBoundary` established the cause: blur followed by focus deliberately
reloads the entire page for fresh server authority, so a browser test must not
assume a retained controller/DOM across that boundary. The second run independently
recorded a single recovery read at 2017.588ms for the 2000ms deadline.

The corrected browser E1 tests uninterrupted initial automatic recovery and
coalescing explicit Refresh clicks during cooldown, retaining initial error,
no-false-loading, exactly-two list requests and minimum Retry-After assertions.
Retained-controller suspend/resume is tested permanently with injected timers and
React; real browser authority revocation/account switching remain covered in E3
and retained journeys. No authentication response, quota, page-reload protection
or application code was changed to accommodate these test-only corrections.

The next complete candidate passed 20 scenarios, including E1–E3 and all posting
journeys/web restart, then stopped opening retained case H: the real session GET
returned 429 with `Retry-After: 9`, and the security boundary correctly concealed
the page. It recorded 20 passes / 2 failures including the parent (95.102s Node);
case I was not reached. The entry's navigation helper now follows the existing
bounded observed-session-429 convention: honour the actual server deadline, reload
for a fresh authority check, and retain the original loaded/detail/denial assertions.
At most two retries are permitted per navigation. It neither fabricates
authentication nor changes quotas or production recovery.
The final complete run used that recovery once, honouring the observed nine-second
session deadline. Original H and I passed unchanged. Browser exceptions/crashes,
web error chunks, renderer exits and application console errors were zero; 41
HTTP/resource console messages from the exercised requests are retained rather
than described as zero console output. One actual web restart and full
browser/web/realtime/schema cleanup passed, with natural process termination.

The run uses only a newly created, nonce-schema PostGIS environment bound to local
ports. Independent final disposable-environment cleanup is recorded below.
At **20 December 2026, 15:54:47 UTC**, guarded cleanup passed two independent
read-only audits of each of the three disposable databases: zero fixture/other
schemas, non-extension public relations, other clients, temporary roles, unexpected
databases, prepared transactions or replication slots. The exact PostGIS template
database was verified. Only the E-labelled container, its exclusive anonymous
volume and private configuration were removed. All five pre-existing containers
and four protected volumes remain; ports 64819/64751/64752 rebound successfully.
No database reset or final schema deletion was used to conceal retained resources.

This ticket does not requalify the historical default Edge renderer issue described
in 015C/015D, or the existing optional-realtime-disabled remote-withdrawal limits.
Repeated 429s beyond two automatic attempts intentionally require manual refresh;
moderation resubmission always requires explicit user action. The server remains
the source of permission and capability decisions.
The ignored `.next` test artifact embeds the isolated local realtime origin;
rebuild with the intended environment before using it outside this qualification.

## Changed files and delivery

- Presentation: `posting-mutes.ts`, `presentation.tsx`, `posting-actions.tsx`.
- Recovery/lifecycle: `member-management-controller.ts`, `workspace.tsx`.
- Regression coverage: new `chat-posting-mute-presentation.test.ts` and
  `chat-member-management-rate-limit.test.ts`; existing posting client, React UI
  and member-management browser tests.
- This handover records the focused correction; earlier handovers remain historical.

The new normal commit/push and exact remote/PR/Actions verification are recorded
in the delivery report and PR #10. PR #10 remains a draft with its existing base;
main is not merged or modified.
