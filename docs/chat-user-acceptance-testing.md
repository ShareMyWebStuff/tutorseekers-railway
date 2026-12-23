# Group chat acceptance sheet

**PENDING STAGING**. No manual results have been entered. Use this sheet only on authorised, isolated staging. Record the build SHA, date, browser, device, enabled flags, tester alias and room names. Copy the sheet for repeat runs. Enter a short redacted observation under Actual and Pass or Fail under Result. Use Pending with a reason for unavailable features. A disabled feature has no positive test result.

## Set up

- Ask the operator for fictional accounts in separate browser profiles. Alex is a platform administrator, Tess a verified eligible adult tutor, Uma an unverified tutor, Sam and Jo eligible adult students, Pat an eligible adult parent, Mo a current authorised room moderator and Lee an eligible non-member. Give ordinary participants messaging access. Also prepare fictional unknown-age, under-18, messaging-disabled and blocked cases. Never involve real children or use real safeguarding information.
- Use [the role matrix](chat-security-safeguarding-assurance.md#5-role-and-permission-matrix). Signing up as a tutor does not grant verification. An administrator's management rights do not confer ordinary membership. A parent has independent access only.
- Ask for two disposable active adult rooms A and B, a private room, an approval room, and a room with more than one page of numbered fictional messages. Use a separate disposable room for lifecycle changes. Confirm the operator can restore test fixtures. Never run local seed scripts against staging.
- Use only invented text such as “Lesson 01”. Keep two sessions visible side by side for live checks. Record only timings, counts, status codes and outcomes. Stop and notify the operator privately if protected content appears unexpectedly. Avoid capturing message bodies, credentials, file links or report evidence.

## Management and admission

| ID | Role | Before | Steps | Expected | Actual | Result |
| --- | --- | --- | --- | --- | --- | --- |
| R01 | Alex | Unique room name | Go to `/admin/chat-rooms/new`. Set rules, public visibility and adult audience. Save a draft. Check discovery as Sam | One platform draft, hidden from Sam | ___ | ___ |
| R02 | Alex, Sam | R01 reviewed | Publish that test draft deliberately. Search as Sam and try opening history before joining | Discoverable, no automatic admission or protected history | ___ | ___ |
| R03 | Tess | Eligible owner | Open `/tutor/chat-rooms/new`, save a draft and check My Teaching Rooms. Review visibility before publishing the disposable room | Private draft by default. Only authorised owner controls for this room | ___ | ___ |
| R04 | Uma, Sam, Pat | No tutor authority | Visit the tutor creation address and try management via the dashboard | No creation, management or private owner information | ___ | ___ |
| R05 | Sam, Jo | Public A, both eligible | Join separately and open A. Revisit the directory | Both are current members once and can read and post | ___ | ___ |
| R06 | Lee, manager | Private and approval rooms | Try discovery and a direct chat link. Request admission to the approval room. Check before and after manager approval. Accept an authorised private invitation separately | Private room concealed until authorised. No pending history. Access begins only with valid admission | ___ | ___ |
| R07 | Restricted fixtures, Pat | Ineligible age, disabled messaging or supervised participation | Try discovery, direct URL, joining and sending. Check Pat cannot inherit another account's access | Ineligible participation denied with no protected history or identity leakage | ___ | ___ |
| R08 | Alex, Sam | Sam reading disposable active room | Suspend it. Try sending, refreshing and reopening as Sam. Check available actions as Alex | Ordinary access ends. No direct archive from suspension | ___ | ___ |
| R09 | Alex, Sam | R08, still eligible for restoration | Restore to active explicitly, then archive. Test old member read, new join and send | Existing authorised history readable. Ordinary discovery, admission and sending closed | ___ | ___ |

## Review the six proposed community rooms

Use [the manual six-room procedure](chat-room-administration.md#database-and-local-setup). Check operator-prepared drafts first. Run live checks only after separate review and individual publication approval. Default posting is **All eligible active members** unless a reviewed exception applies. Check rules and assigned moderation cover. No automatic creation, publication or membership.

| ID | Role | Before | Steps | Expected | Actual | Result |
| --- | --- | --- | --- | --- | --- | --- |
| D01 | Alex, Sam | General Chat draft | Review visibility and audience. After approval search, join and send | Public to eligible adults. Explicit membership required | ___ | ___ |
| D02 | Alex, Pat | Mathematics draft | Check rules and eligibility. After approval join as Pat | Public to eligible adults including eligible parents | ___ | ___ |
| D03 | Alex, Jo | Science draft | Review settings and check before and after joining | Public to eligible adults. History only after joining | ___ | ___ |
| D04 | Alex, Tess | English draft | Review settings and join as verified Tess | Public to eligible adults including verified tutors | ___ | ___ |
| D05 | Alex, Sam | Exam Preparation draft | Review settings. Try an unknown-age account, then Sam | Public to eligible adults only. Unknown age denied | ___ | ___ |
| D06 | Alex, Tess, Uma, Pat | Tutors' Lounge draft | Check public visibility and verified tutor audience. Compare discovery, direct link and join | Only eligible verified adult tutors discover and participate. Uma and Pat denied | ___ | ___ |

## Messaging and optional features

| ID | Role | Before | Steps | Expected | Actual | Result |
| --- | --- | --- | --- | --- | --- | --- |
| M01 | Sam, Jo, Pat | All joined A, live status | Send three numbered messages in turn. Compare both recipients without refreshing | Same committed order, once each, correct sender and room | ___ | ___ |
| M02 | Jo, Sam | Long history | Note first visible row. Load older messages while Sam sends one more | Earlier rows prepend in order, position retained, no missing or duplicate boundary row | ___ | ___ |
| M03 | Jo, Sam | Jo away from A | Send two as Sam. Inspect Jo's counts, open A, read and mark all read. Check Jo's second tab | Unread state advances for Jo and converges across tabs. No other member's read details | ___ | ___ |
| M04 | Sam, Jo | Both in foreground | Under Account privacy enable room presence for Sam. Open a second Sam tab, then turn sharing off | One eligible visible account, then hidden. No hidden-user count or blocked participant disclosure | ___ | ___ |
| M05 | Sam, Jo | Both room presence and typing sharing enabled for Sam | Type without sending, pause, resume, then withdraw typing consent | Jo sees one indicator, expiry and withdrawal. No durable message or unread change | ___ | ___ |
| M06 | Sam, Jo | Jo in A | Disconnect Jo's device. Send numbered messages as Sam. Reconnect Jo | Fresh live status, missed messages recovered once in order without a manual reload | ___ | ___ |
| F01 | Jo | Replies enabled | Use Message actions to reply to Sam. Open the original | Correct permitted parent and reply. No unrelated history | ___ | ___ |
| F02 | Sam, Jo | Mentions enabled | Type @ and select Jo from suggestions. Send and inspect as Jo | Eligible match and correct mention. No blocked or inaccessible suggestion | ___ | ___ |
| F03 | Sam, Jo | Reactions enabled | Add then remove one reaction while Jo watches | Counts converge once per change | ___ | ___ |
| F04 | Sam, Jo | Editing enabled, own recent message | Edit as Sam. Try to edit it as Jo | Updated text appears for both. Jo cannot edit Sam's text | ___ | ___ |
| F05 | Tess, Jo | Pins enabled, Tess authorised in owned room | Pin an eligible message. Open the pin as Jo, then unpin as Tess | Correct message reachable and pin removed for both | ___ | ___ |
| F06 | Jo, Sam | Saved messages enabled | Save a row as Jo. Check Saved messages as both. Remove the save | Only Jo sees that association. Removal persists | ___ | ___ |
| F07 | Jo | Matching text in A and B | Search in A and open a result. Repeat after removal of the target | Only authorised A results. Removed body cannot be recovered | ___ | ___ |

## Moderation and safeguarding

| ID | Role | Before | Steps | Expected | Actual | Result |
| --- | --- | --- | --- | --- | --- | --- |
| S01 | Jo | Moderation enabled, incoming message | Choose Report message and Other. Submit empty, then enter a fictional explanation and submit once | Accessible required-field feedback, one confirmation and no public report notice | ___ | ___ |
| S02 | Alex | S01 accepted | Open `/admin/chat-rooms/reports`, review case and inspect with an authorised reason | Queue hides evidence. Permitted inspection is scoped and audited | ___ | ___ |
| S03 | Alex, Jo | Open ordinary case, Jo has original visible | Remove the message with a reason. Check both tabs, history, search and reply context | Removed body stays unavailable to ordinary readers after refresh or replay | ___ | ___ |
| S04 | Alex, Sam | Sam active in A and B | Remove Sam from A through Manage members. Try Back, direct URL, older history and sending | A closes and stays protected without fresh admission. B is unaffected | ___ | ___ |
| S05 | Jo, Mo, Alex | New neutral test message | Submit a child safeguarding report using fictional placeholder text. Compare ordinary moderator and eligible administrator access | Protected case restricted to authorised administration. No ordinary evidence, reporter or alert disclosure | ___ | ___ |
| S06 | Alex, Pat | Posting mutes enabled | Mute Pat with a reason. Test read, incoming delivery and send, then revoke | Reading and incoming delivery continue, sending blocked until current permission returns | ___ | ___ |
| S07 | Blocked pair | Current members with bilateral block effect | Compare history, mention suggestions, typing and participants. Refresh | Restricted content and activity remain hidden in both directions | ___ | ___ |

## Attachments

Use [the existing harmless file fixtures](../tests/browser/chat-attachments-browser.test.ts) and the [file acceptance procedure](ts-chat-027-handover.md#manual-acceptance-before-enablement). Arrange failure simulations with the staging operator only.

| ID | Role | Before | Steps | Expected | Actual | Result |
| --- | --- | --- | --- | --- | --- | --- |
| A01 | Sam | Uploads enabled | Attach `Drop.txt` containing only “Drop”. Review progress and send once approved | Allowed text file accepted, one message | ___ | ___ |
| A02 | Sam | Same room | Select harmless plain text named `Blocked.html` | Unsupported type rejected with clear feedback, no published file | ___ | ___ |
| A03 | Sam, Jo | Operator holds test worker before processing | Attach the safe PNG fixture. Try sending while pending. Ask operator to resume | Quarantined until clean approval. No pending publication or recipient access | ___ | ___ |
| A04 | Jo | Approved file sent | Preview the PNG and download the text file as a member | Correct file and content through authorised delivery | ___ | ___ |
| A05 | Lee, removed member | No current access | Try the same protected resource within each test session and revisit an old preview | Metadata and bytes denied. Old preview cannot restore access | ___ | ___ |
| A06 | Operator, Sam | Isolated scanner interruption approved | Make scanner unavailable, upload safe text and check private status. Restore scanner and confirm a clean canary | No approval during outage. Bounded retry or terminal failure, visible operational warning and successful recovery | ___ | ___ |
| A07 | Jo, Alex | Separate approved captioned file, moderation enabled | Report the message for safeguarding with fictional text. Revisit the open preview, search and download as an ordinary member | Case protection conceals file details and bytes. The eligible caption remains until removal. Evidence stays restricted | ___ | ___ |

## Recovery, devices and accessibility

| ID | Role | Before | Steps | Expected | Actual | Result |
| --- | --- | --- | --- | --- | --- | --- |
| C01 | Jo | A and B joined | Refresh A, switch through the directory to B and return rapidly. Use Back and Forward | Correct URL, history and live state. No previous-room flash, callback or draft transfer | ___ | ___ |
| C02 | Jo, Sam | Jo has two tabs and a private draft | Sign out and sign in as Sam. Revisit the old history in both tabs | No Jo draft, saved state or protected history restored. New identity checked afresh | ___ | ___ |
| C03 | Jo, operator | Short remaining staging session lifetime | Let the session expire while viewing A. Try read and send, then sign in again | Expired access closes. Current membership checked again before use | ___ | ___ |
| C04 | Jo | Two active tabs | Read in one, switch rooms in the other and close it. Send one new message from Sam | Independent tabs, converged unread state, no duplicate delivery. Check [CHAT-R73F](chat-release-readiness.md#chat-r73f--p2--pending-staging) | ___ | ___ |
| C05 | Jo | Desktop, phone and tablet-sized viewport | Repeat directory, composer, long message, menus and older history on each. Rotate and zoom | Readable layout and reachable controls without clipping or lost content | ___ | ___ |
| C06 | Jo | Keyboard only | Tab through room controls. Open Message actions with Enter or Down. Press Escape. Repeat with report dialog | Visible logical focus, no trap, return to the invoking button | ___ | ___ |
| C07 | Jo | Screen reader enabled | Find history and composer by name. Receive one message, submit invalid report and correct it | Understandable labels, error associated with field, status announced without disruptive repetition | ___ | ___ |

Compare [automated coverage](chat-security-safeguarding-assurance.md#12-automated-coverage), [presence](ts-chat-010a-handover.md), [typing](ts-chat-011-handover.md) and [moderation policy](chat-room-moderation.md). Record failures with test ID, reproducibility and severity. Restore operator-controlled services and settings, close test sessions and retain audit evidence under the agreed policy. Record owner decision and pending retests separately.
