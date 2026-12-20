# TS-CHAT-014 exact 68-case source coverage audit

All **68 requirements** map to **102 exact permanent references** with current source lines verified. Source coverage remains separate from execution. All 36 latest required command families passed naturally, and the final native qualification passed three consecutive complete 21/21-record, 20-functional-scenario runs on the same 531-file source hash `c358e0f0de1e5f34b1e3825a8766f15087fb5a0ee0f78e9880719455a70c8e2f`, build `zwKla5gOJNrsPAG0_d0uP`. Full timings, source epochs, historical failures and cleanup are in [the handover](ts-chat-014-handover.md) and [validation ledger](ts-chat-014-validation.md). Native10 remains historical and is not counted among the final three.

Moderation benchmark6 is qualified on its actual unchanged 71-file dependency hash `391f099a8c26e4f0da4cd8d43d67afa536a17b3c77d2a711e419305a994da3d2`; older moderation measurements remain historical. Both existing unread/notification benchmarks and independent cleanup checks passed. Controlled manager/controller workloads are not 1,000 rendering browsers, and each native run does not independently execute all 68 requirements.

| Case | Requirement | Exact permanent references and scope |
| ---: | --- | --- |
| 1 | Eligible member reports another participant's message. | [D1](#d1); [NB](#nb) |
| 2 | Own-message reporting rejected. | [D16](#d16); [NC](#nc) |
| 3 | Duplicate active report rejected or handled idempotently. | [D2](#d2); [NC](#nc) |
| 4 | Multiple users report the same message. | [D3](#d3); [NC](#nc) |
| 5 | Invalid category rejected. | [A1](#a1). A1 rejects category="invalid"; no native claim. |
| 6 | Excessive report text rejected. | [A1](#a1). A1 rejects 2,001-character information; oversized HTTP body is separately tested by A5. |
| 7 | Additional information required for Other. | [A1](#a1); [U1](#u1); [NB](#nb) |
| 8 | Inaccessible room rejected. | [D24](#d24). D24 rejects a fresh non-member using an authorized reader's actual captured context. |
| 9 | Message belonging to another room rejected. | [D16](#d16) |
| 10 | Blocked-author reporting rejected. | [D16](#d16). D16 tests both block directions. |
| 11 | Historical boundary respected. | [D16](#d16) |
| 12 | Removed membership cannot report. | [D17](#d17); [NS](#ns) |
| 13 | Report rate limiting. | [D15](#d15) |
| 14 | Safe retry after temporary failure. | [U1](#u1); [NC](#nc). NC injects one report POST503, then uses the real successful API with retained input. |
| 15 | Ordinary member cannot access moderation queue. | [D4](#d4); [NA](#na) |
| 16 | Moderator accesses authorised room reports. | [D10](#d10); [ND](#nd) |
| 17 | Moderator cannot access unrelated rooms. | [D24](#d24). D24 scopes a moderator to an independent tutor-owned room and rejects foreign queue, detail, inspection and actions. |
| 18 | Moderator cannot moderate a peer moderator. | [D9](#d9) |
| 19 | Moderator cannot moderate the owner. | [D9](#d9); [NG](#ng) |
| 20 | Tutor owner can moderate an ordinary member. | [D12](#d12); [NF](#nf). D12 uses room authority to remove an ordinary member; NF exercises owner restoration. |
| 21 | Tutor owner cannot investigate their own message. | [D9](#d9); [NG](#ng) |
| 22 | Tutor owner cannot access another tutor's queue. | [D24](#d24). D24 uses two different tutor owners; rejected requests leave the audit unchanged. |
| 23 | Administrator can inspect a valid reported target. | [D5](#d5); [NG](#ng) |
| 24 | Administrator cannot browse unrestricted conversations. | [D5](#d5); [NA](#na); [NG](#ng). D5 rejects ordinary administrator history; NG inspects one target without its neighbour. |
| 25 | Evidence inspection creates an audit record. | [D5](#d5); [ND](#nd) |
| 26 | Failed audit write prevents evidence disclosure. | [D6](#d6) |
| 27 | Revoked investigator loses access. | [D18](#d18); [D21](#d21); [NK](#nk) |
| 28 | Concurrent decisions are handled safely. | [D19](#d19); [NR](#nr). D19 races different eligible investigators; NR races distinct same-administrator requests. Each requires exactly one commit. |
| 29 | Safeguarding report reaches protected administrator queue. | [D7](#d7); [NH](#nh). D7 expands into sexual_inappropriate, child_safeguarding and grooming subtests. |
| 30 | Room moderator cannot inspect safeguarding evidence. | [D7](#d7); [NH](#nh) |
| 31 | Tutor owner cannot inspect safeguarding evidence. | [D7](#d7); [NH](#nh) |
| 32 | Reporter identity remains protected. | [D8](#d8); [A2](#a2); [A3](#a3); [ND](#nd); [NH](#nh) |
| 33 | Escalation withdraws lower-level access. | [D11](#d11); [NI](#ni) |
| 34 | Sensitive content excluded from realtime payloads. | [T1](#t1); [NH](#nh). T1 enforces exact event allowlists; native also inspects observed frames for protected strings. |
| 35 | Safeguarding authority cannot be bypassed by role changes. | [D13](#d13); [D14](#d14); [D22](#d22); [D25](#d25) |
| 36 | Original database message remains immutable. | [D12](#d12); [D20](#d20); [V1](#v1); [NE](#ne) |
| 37 | Removed message returns an authorised placeholder. | [V1](#v1); [V4](#v4); [NE](#ne) |
| 38 | Original content absent from ordinary history. | [V1](#v1) |
| 39 | Original content absent from pagination. | [V1](#v1) |
| 40 | Original content absent from reconciliation. | [V1](#v1); [C3](#c3) |
| 41 | Original content absent from idempotent send retries. | [V1](#v1); [C5](#c5); [NE](#ne) |
| 42 | Existing connected conversation removes original content. | [C1](#c1); [NE](#ne); [T4](#t4); [T6](#t6); [T7](#t7); [T9](#t9); [T10](#t10); [X1](#x1); [X3](#x3); [X8](#x8); [X10](#x10); [X11](#x11) |
| 43 | Delayed response cannot restore removed content. | [C2](#c2); [C3](#c3); [C5](#c5); [NN](#nn); [T8](#t8); [X4](#x4) |
| 44 | Blocked content remains undiscoverable. | [V3](#v3); [V4](#v4). V3 covers blocked author; V4 covers new admission boundaries. |
| 45 | Removed content excluded from unread counts. | [V2](#v2); [NO](#no); [V5](#v5) |
| 46 | Unread divider moves correctly. | [C6](#c6); [C7](#c7); [NO](#no) |
| 47 | Cursor advancement handles removed-message gaps. | [V2](#v2); [C7](#c7); [NO](#no) |
| 48 | Pending notifications are safely reconciled. | [W1](#w1); [W2](#w2); [W3](#w3); [NP](#np) |
| 49 | Multiple tabs update. | [NE](#ne). NE uses two actual same-profile authenticated tabs. |
| 50 | Multiple devices update. | [NE](#ne). NE uses an independent authenticated author browser context; not a claim of separate physical hardware. |
| 51 | Reconnection restores correct moderation state. | [C4](#c4); [NQ](#nq). NQ physically toggles BrowserContext offline/online. |
| 52 | Authorised restoration succeeds. | [D12](#d12); [NF](#nf); [NQ](#nq) |
| 53 | Lower authority cannot override higher authority. | [D13](#d13) |
| 54 | Historical moderation evidence remains available. | [D12](#d12); [D23](#d23); [NF](#nf); [V4](#v4) |
| 55 | Restored content respects current blocking. | [V3](#v3). V3 restored-while-blocked and suppression after unblocking passed in the53/53 final-moderation-scale-green execution. |
| 56 | Restoration preserves read cursors. | [V2](#v2); [NF](#nf) |
| 57 | Restoration does not create a new-message notification. | [V3](#v3); [W3](#w3); [NF](#nf); [NQ](#nq) |
| 58 | Ordinary group messaging remains operational. | [NM](#nm) |
| 59 | Private messaging remains independent. | [NM](#nm). NM fingerprints exact private state; full private-message regression commands remain independently required. |
| 60 | Existing notification preferences remain operational. | [NP](#np); [NM](#nm); [R11](#r11); [R12](#r12) |
| 61 | Existing typing indicators remain operational. | [R7](#r7); [R8](#r8). Exact retained typing regression titles; typing browser and performance commands remain required. |
| 62 | Existing occupancy remains operational. | [R9](#r9); [R10](#r10). Exact retained occupancy regression titles; full occupancy family remains required. |
| 63 | Existing unread visibility remains operational. | [R1](#r1); [R2](#r2); [NO](#no) |
| 64 | Membership churn does not starve reconciliation. | [I2](#i2); [T2](#t2); [T3](#t3); [R3](#r3); [R4](#r4); [T4](#t4); [T5](#t5); [T6](#t6); [T8](#t8); [T9](#t9); [T10](#t10); [X2](#x2); [X9](#x9). R4 is the exact existing membership-churn browser scenario. Current moderation benchmark 6 additionally measured sustained publication fairness; it does not replace R4 or its separately recorded browser execution. |
| 65 | Existing safeguarding restrictions remain effective. | [R5](#r5); [R6](#r6) |
| 66 | Moderator logout clears protected evidence. | [NK2](#nk2); [I1](#i1). NK2 literally signs out a moderator with protected evidence, signs back in, and requires new explicit inspection; it passed in full21/21 native10. |
| 67 | Account switching does not expose previous evidence. | [A4](#a4); [I1](#i1); [NL](#nl) |
| 68 | Shutdown releases timers, listeners and resources. | [NM](#nm); [T4](#t4); [X5](#x5); [X6](#x6); [X7](#x7). NM checks all managers, pools, sockets, dispatcher, listener and timers after stop; benchmark separately checks stopped publisher and schema/connections. Owned-container removal is later. |

## Permanent reference inventory

### D1

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L45) — **eligible reporting creates one permanent case, private acknowledgement and immutable reporter record**

### D2

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L53) — **same logical report and active duplicate do not spend another intake allowance**

### D3

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L62) — **independent reporters share a case without exposing their identities or explanations**

### D4

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L92) — **ordinary members, the original author and any case reporter cannot investigate or assign themselves**

### D5

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L100) — **explicit inspection audits before disclosing only the exact original target**

### D6

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L152) — **audit write failure prevents protected evidence and reporter-details disclosure**

### D7

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L161) — **${category} goes directly to the isolated protected administrator queue**

### D8

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L166) — **reporter identity and identifying explanations require separate reasoned administrator inspection**

### D9

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L173) — **room moderators cannot investigate peer moderators or tutor owners, owners may investigate a moderator**

### D10

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L182) — **assignment, review, protected notes and resolution are revisioned and append-only**

### D11

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L193) — **escalation atomically withdraws lower authority without disclosing protected action results**

### D12

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L199) — **removal and restoration retain immutable originals, monotone change sequence and protected audits**

### D13

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L209) — **administrator restoration and no-action decisions retain their floor through reopen and account retirement**

### D14

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L225) — **a historical administrator author is protected after role loss or identity retirement**

### D15

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L243) — **ordinary budget exhaustion cannot consume or silently discard the separate safeguarding intake**

### D16

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L262) — **own messages, wrong rooms, blocked authors and old admission history are not reportable**

### D17

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L276) — **report admission contexts cannot survive role change, leave/rejoin or account switching**

### D18

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L282) — **a revoked investigator session cannot inspect previously loaded evidence or mutate a case**

### D19

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L289) — **concurrent decisions commit one revisioned action and identical retries never duplicate the action**

### D20

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L329) — **report evidence and higher decision authority cannot be rewritten by direct SQL**

### D21

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L384) — **room suspension and moderator demotion withdraw case inspection while administrator inspection stays target-scoped**

### D22

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L396) — **protected classification, immutable author ceiling and audited visibility cannot be reset through SQL**

### D23

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L404) — **protected investigation activity is paginated with a separate inspection audit for every page**

### D24

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L417) — **independent tutor ownership never grants another room's queue, evidence or moderation actions**

### V1

[tests/integration/chat-moderation-visibility.test.ts](../tests/integration/chat-moderation-visibility.test.ts#L41) — **raw history, opaque older/newer pages, reconciliation, authority and author retry all mask the body**

### V2

[tests/integration/chat-moderation-visibility.test.ts](../tests/integration/chat-moderation-visibility.test.ts#L61) — **removal adjusts every unread projection, stale mark-all conflicts and visible peers bridge the removed gap**

### V3

[tests/integration/chat-moderation-visibility.test.ts](../tests/integration/chat-moderation-visibility.test.ts#L77) — **removed targets remain eligible for private withdrawal, and restoration never bypasses current blocking or becomes a new alert**

### V4

[tests/integration/chat-moderation-visibility.test.ts](../tests/integration/chat-moderation-visibility.test.ts#L102) — **new admission boundaries never gain placeholders and retired authors retain protected removal evidence**

### A1

[tests/chat-message-moderation-api.test.ts](../tests/chat-message-moderation-api.test.ts#L41) — **report categories and meaningful plain-text validation preserve every explicit intake choice**

### A2

[tests/chat-message-moderation-api.test.ts](../tests/chat-message-moderation-api.test.ts#L69) — **queue and GET details are exact metadata projections with no protected notes or reporter-role inference**

### A3

[tests/chat-message-moderation-api.test.ts](../tests/chat-message-moderation-api.test.ts#L77) — **protected evidence and reporter details are explicit separate reasoned POST operations**

### A4

[tests/chat-message-moderation-api.test.ts](../tests/chat-message-moderation-api.test.ts#L90) — **stale account and session ownership headers cannot read or mutate another signed-in identity**

### A5

[tests/chat-message-moderation-api.test.ts](../tests/chat-message-moderation-api.test.ts#L101) — **CSRF, unexpected selectors, malformed targets, oversized bodies and missing report contexts fail closed**

### C1

[tests/chat-message-moderation-client.test.ts](../tests/chat-message-moderation-client.test.ts#L26) — **removal hints immediately conceal only the retained target and preserve composer/window state**

### C2

[tests/chat-message-moderation-client.test.ts](../tests/chat-message-moderation-client.test.ts#L34) — **a held old history page cannot restore removed text or overwrite a newer restoration**

### C3

[tests/chat-message-moderation-client.test.ts](../tests/chat-message-moderation-client.test.ts#L51) — **held reconciliation and authority responses apply monotone content fences to all copies**

### C4

[tests/chat-message-moderation-client.test.ts](../tests/chat-message-moderation-client.test.ts#L65) — **reconnect repairs a missed removal across the retained older window without moving the draft or anchor**

### C5

[tests/chat-message-moderation-client.test.ts](../tests/chat-message-moderation-client.test.ts#L75) — **a held send ACK cannot show removed original text and pre-ACK bodies never enter ordinary history**

### C6

[tests/chat-message-moderation-client.test.ts](../tests/chat-message-moderation-client.test.ts#L102) — **removed history markup has no author, original content, report action or unread boundary**

### C7

[tests/chat-message-moderation-client.test.ts](../tests/chat-message-moderation-client.test.ts#L110) — **visible unread prefixes skip removed gaps and never rewind to a restored message behind the boundary**

### I1

[tests/chat-moderation-client.test.ts](../tests/chat-moderation-client.test.ts#L86) — **a late explicit evidence response cannot repopulate state after authority loss**

### I2

[tests/chat-moderation-client.test.ts](../tests/chat-moderation-client.test.ts#L48) — **ordinary queue hints before every continuation make progress with one bounded follow-up**

### U1

[tests/chat-moderation-ui-react.test.ts](../tests/chat-moderation-ui-react.test.ts#L123) — **report dialog pauses read observation, validates Other and safely retries the same report**

### U2

[tests/chat-moderation-ui-react.test.ts](../tests/chat-moderation-ui-react.test.ts#L151) — **local signout concealment fences report submission and recovery keeps the same unsaved information**

### T1

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L128) — **moderation contracts reject evidence fields, hidden identifiers, extra fields and noncanonical revisions**

### T2

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L141) — **continuous ordinary case churn preserves a yielded 1000-viewer content publication**

### T3

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L175) — **ordinary case churn preserves all 1000 investigator hints and coalesces each viewer once**

### W1

[tests/chat-moderation-notifications.test.ts](../tests/chat-moderation-notifications.test.ts#L17) — **targeted removal subtracts one same-room contribution without restarting presentation or sound**

### W2

[tests/chat-moderation-notifications.test.ts](../tests/chat-moderation-notifications.test.ts#L27) — **removal of a final contributor withdraws only its card and preserves an independent pending room**

### W3

[tests/chat-moderation-notifications.test.ts](../tests/chat-moderation-notifications.test.ts#L35) — **withdrawal before receipt fences a delayed original and never presents restoration as a new message**

### D25

[tests/integration/chat-message-moderation.test.ts](../tests/integration/chat-message-moderation.test.ts#L108) — **an original-author promotion waits for a currently authorised inspection to commit**

### V5

[tests/integration/chat-moderation-visibility.test.ts](../tests/integration/chat-moderation-visibility.test.ts#L115) — **large removed-message sets preserve exact unread counts without a message-by-removal scan**

### T4

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L239) — **security-fence capacity overload recovers once and never emits held stale content**

### T5

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L263) — **duplicate marks at the 512-entry fence bound preserve safe publication**

### T6

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L21) — **fresh SQL revisions progress through every current viewer and deduplicate the coalesced follow-up**

### T7

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L49) — **adjacent bigint moderation revisions reject obsolete SQL without rounding**

### T8

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L65) — **SQL-ahead jobs retain exact scope coverage until late notification confirmation**

### T9

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L86) — **coalesced current revisions reach replacement views and new sessions without repeating unchanged scopes**

### T10

[tests/realtime-room-moderation.test.ts](../tests/realtime-room-moderation.test.ts#L107) — **newer revisions during yielded publication preserve current progress and independent authority fences**

### X1

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L10) — **delivery receipts bind actual weak views, semantic epochs and monotone message revisions**

### X2

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L27) — **false or throwing routes spend no coverage and can later deliver the same revision**

### X3

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L37) — **revision and security guards fence routing before send and receipts after reentrant signals**

### X4

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L49) — **reentrant newer receipts never downgrade revision or double charge a weak view**

### X5

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L59) — **global cells recover once before over-cap callbacks without relying on garbage collection**

### X6

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L74) — **opaque jobs have a global bound and clear releases all accounting**

### X7

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L83) — **nested ${action} during send never resurrects receipt cells**

### X8

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L116) — **actual routing covers replacement subscriptions, new sockets and independent sessions once each**

### X9

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L127) — **routing zero current views or failed transport cannot suppress a later valid route**

### X10

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L134) — **current role, admission, session, expiry and health gates precede actual delivery receipts**

### X11

[tests/realtime-room-moderation-delivery.test.ts](../tests/realtime-room-moderation-delivery.test.ts#L144) — **new semantic admission receives its hint while ordinary lease renewal does not duplicate**

### NA

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L115) — **A ordinary members and unrelated tutors have no moderation authority; admin metadata does not grant history**

### NB

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L127) — **B incoming message reporting validates explicit input and preserves unread, draft and scroll**

### NC

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L158) — **C duplicate retries are idempotent, reporters stay independent and transient report failure preserves text**

### ND

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L193) — **D explicit target inspection writes audit before evidence and conceals reporter details**

### NE

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L227) — **E moderator removal is atomic, immutable and reaches two tabs plus an independent authenticated device**

### NF

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L267) — **F owner restoration preserves cursors and does not publish a new message or notification**

### NG

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L281) — **G owner cannot investigate own messages while a specific audited admin investigation remains scoped**

### NH

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L293) — **H safeguarding reports route only to protected platform review and reporter inspection is separate**

### NI

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L312) — **I escalation immediately withdraws lower-authority retained evidence without revealing protected details**

### NJ

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L346) — **J mobile and keyboard investigation preserves controls and evidence never overlays navigation**

### NN

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L359) — **N a genuine held history response cannot restore content removed after that response was produced**

### NO

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L401) — **O removal moves the authoritative unread divider and visible peers advance across removed sequence gaps**

### NP

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L427) — **P targeted notification withdrawal corrects aggregation and preserves a different eligible contribution**

### NQ

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L451) — **Q reconnect reconciles authoritative moderation without historical new-message notifications**

### NR

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L464) — **R simultaneous distinct decisions produce one committed removal and one explicit conflict**

### NS

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L473) — **S confirmed membership loss clears an unsent sensitive report and rejects its stale context**

### NK2

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L489) — **K2 moderator logout clears protected evidence and a fresh sign-in requires explicit reinspection**

### NK

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L503) — **K confirmed moderator demotion clears evidence and stale actions cannot succeed**

### NL

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L511) — **L administrator logout and same-context account switching clear prior protected evidence**

### NM

[tests/browser/chat-moderation-browser.test.ts](../tests/browser/chat-moderation-browser.test.ts#L520) — **M ordinary messaging, private state, notification preferences and complete realtime cleanup remain independent**

### R1

[tests/chat-unread-visibility.test.ts](../tests/chat-unread-visibility.test.ts#L15) — **one visible vertical pixel never automatically reads a message**

### R2

[tests/chat-unread-visibility.test.ts](../tests/chat-unread-visibility.test.ts#L80) — **focus outside the conversation does not automatically read**

### R3

[tests/chat-unread-progress.test.ts](../tests/chat-unread-progress.test.ts#L217) — **continuous ordinary hints cannot postpone the fixed metadata refresh deadline or lose the final update**

### R4

[tests/browser/chat-unread-browser.test.ts](../tests/browser/chat-unread-browser.test.ts#L623) — **K5 real membership churn preserves unread progress during delayed HTTP reconciliation**

### R5

[tests/chat-permissions.test.ts](../tests/chat-permissions.test.ts#L107) — **supervised group participation has no owner, guardian-link or administrator exception**

### R6

[tests/integration/chat-membership.test.ts](../tests/integration/chat-membership.test.ts#L64) — **under18, unknown-age, unverified, restricted and administrator accounts receive no admission authority**

### R7

[tests/chat-typing-client.test.ts](../tests/chat-typing-client.test.ts#L48) — **continuous genuine edits refresh at three seconds instead of every keystroke**

### R8

[tests/chat-typing-client.test.ts](../tests/chat-typing-client.test.ts#L209) — **invalidation clears announcements immediately and cannot republish a restored composition**

### R9

[tests/chat-occupancy-client.test.ts](../tests/chat-occupancy-client.test.ts#L32) — **same-revision lease renewal avoids roster queries and expiration conceals every protected occupancy value**

### R10

[tests/browser/chat-occupancy-browser.test.ts](../tests/browser/chat-occupancy-browser.test.ts#L270) — **bilateral blocking filters the count and list for each viewer without affecting unrelated members**

### R11

[tests/browser/chat-notifications-browser.test.ts](../tests/browser/chat-notifications-browser.test.ts#L222) — **D committed mute suppresses alerts and retains real message/unread delivery**

### R12

[tests/browser/chat-notifications-browser.test.ts](../tests/browser/chat-notifications-browser.test.ts#L238) — **E global disable wins over room enable and updates other devices**

## Measurement and execution scope

- Current benchmark 6 used production repositories, actual PostgreSQL and normal triggers, five warm-ups, and 100 measured primary queue/detail/inspection/action samples. Qualified artifacts are final-moderation-benchmark-6/result.json, its precision-reviewed independent check and receipt-accounting audit, and final-benchmark-6-source-delta.json below ignored dist/ts-chat-014. Earlier benchmark failures and historical measurements remain preserved.
- The large fairness workload uses the actual production current-authority store/publisher with 1,000 simulated participant sessions plus one privileged investigator. Controlled native personas separately exercise rendering, authentication and Socket.IO; no 1,000 rendering browsers.
- Sustained delivery during input and subsequent settling must be reported separately. First/middle/final and cross-room progress must come from the final actual artifact.
- Both existing unread latency targets and the notification benchmark passed independently recomputed numeric targets, exact unchanged source proofs and cleanup. Unread covered83 contributions DURING2.524s input and17AFTER; it is not a30second workload. Exit zero alone was not treated as threshold acceptance.
- Qualifying the three final native runs requires a declared relevant source/runtime/helper manifest, retained per-run results and natural termination. Unrelated later test-only changes must be reviewed and disclosed.
- No legal compliance, immediate human intervention, physical speaker output or deletion of external copies is claimed.
