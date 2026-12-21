# TS-CHAT-019: automated group chat spam and content controls

## Implementation and existing behaviour

Both `createChatRoomRepository.persistMessage` and web `createRoomMessageRepository.send`
use `persistRoomMessageInTransaction`. New sends use that shared enforcement point.
Reports, safeguarding intake, review notes, private messages and realtime reads do
not pass through content rejection. No automatic sanctions or investigations exist.

The existing durable HTTP budget remains 30 send attempts per 60 seconds (repository
configuration supports up to 60). The canonical internal persistence method has no
HTTP budget; it now shares the new accepted-message controls. Existing validation
preserves the full submitted body, including edge whitespace, up to 10,000 Unicode
characters. Detection never rewrites persistence or exact UUID/body comparisons.

Ordering: current account/session/room/admission authority; trusted context and
validation; sender lock when spam is enabled; authorised UUID replay/conflict;
current posting mute/permission check; content policy; accepted-message allowances;
message insertion; acceptance metadata in the same transaction; final session
validation and commit. Original transaction and post-commit delivery remain intact.
Rejected sends never insert a message or consume a room sequence. Rollback also
withdraws transactional notifications and acceptance metadata. Moderated UUID
replays retain their existing safe projection and admission rules.

## Configuration

All settings are server-only. There are no new dependencies or external requests.
These are configurable product defaults, not universal safeguarding standards.

| Setting | Default | Supported values |
| --- | --- | --- |
| `CHAT_CONTENT_CONTROLS_ENABLED` | `false` | exact `true`/`false` |
| `CHAT_SPAM_CONTROLS_ENABLED` | `false` | exact `true`/`false` |
| `CHAT_SPAM_BURST_LIMIT` | `8` | integer 1–100 |
| `CHAT_SPAM_BURST_WINDOW_SECONDS` | `10` | integer 1–300 |
| `CHAT_SPAM_DUPLICATE_LIMIT` | `3` | integer 1–100 |
| `CHAT_SPAM_DUPLICATE_WINDOW_SECONDS` | `60` | integer 1–300 |
| `CHAT_SPAM_FINGERPRINT_KEY` | unset | required for spam: 64 hex characters / 32 random bytes |
| `CHAT_CONTENT_MAX_LINKS` | `3` | integer 0–100 |
| `CHAT_CONTENT_CONTACT_POLICY` | `disabled` | `disabled`, `students`, `everyone` |
| `CHAT_CONTENT_PROHIBITED_PHRASES_JSON` | `[]` | JSON string array: ≤100 phrases, 1–160 normalised Unicode characters each, ≤16,000 source characters |

Use `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`
to generate the dedicated fingerprint key privately. Do not reuse auth, email or
push secrets. Keep it identical on every writer and never expose it to clients.
Enabled malformed configuration fails new sends with a generic temporary error;
it never silently disables enforcement or returns private configuration. Disabled
features ignore their subordinate settings. Authorised accepted retries precede
new-policy configuration evaluation and remain replayable.

## Detection and false positives

Detection uses NFKC, lowercase, collapsed whitespace and removal of U+200B, U+2060
and U+FEFF. It preserves punctuation, mathematical symbols and linguistic joiners.
Duplicate detection requires at least 12 normalised Unicode characters, counts only
the same sender/room, and allows three equivalents. Short Yes/No/4/OK responses
still count toward the account-wide burst allowance. No fuzzy matching exists.

Links recognise separated HTTP, HTTPS and www-style URLs with a dotted hostname.
Three educational references are allowed by default. No DNS, fetch, preview or
HTML conversion occurs. Obfuscated, scheme-less and concatenated URL formats are
not comprehensively detected. Plain decimals and programming operators are not URLs.

Contact policy uses the current database `student` role, never inferred age.
Conservative rules recognise ordinary ASCII email addresses, common UK national/
+44/0044 telephone formats, selected explicit messaging links and contact invitations.
Reserved example.com/net/org and .test addresses permit programming examples.
Dates, ISBN-labelled numbers and short answers are excluded by format. A bare UK
phone-shaped 11-digit educational identifier can still be rejected when enabled;
non-UK, obfuscated or unusual formats may be missed. This is not complete
safeguarding protection. Contact enforcement defaults disabled pending product review.

Prohibited phrases are literals with Unicode word boundaries and normalised spaces.
No configuration is compiled as a regular expression. Context, irony, languages
without spaces and safeguarding discussions require careful phrase-list review.
There is no bundled profanity list. Reporting remains available regardless of policy.

## Database, concurrency and retention

Additive migration 034 creates `chat_room_content_acceptance`: message/account/room
references, keyed SHA-256 HMAC or NULL for short content, acceptedAt and expiresAt.
It stores no original/normalised bodies. No realtime/public table grants are added.
Cascade deletion follows existing message, identity and room retention.

The existing account/profile/identity/session/room/membership locks precede one
transaction-scoped advisory lock per sender. No operation takes another room or
sender after that lock. Independent rooms and processes therefore share the burst
allowance without a global lock. UUID lookup follows this lock, so concurrent
accepted retries do not consume another allowance. Each query uses the current
PostgreSQL clock and an indexed range, LIMIT at most 100; counts are not historical
message scans. At most one acceptance row is inserted per newly accepted message.

Metadata expires logically after the larger configured window (at most 300 seconds).
Each accepted send reclaims up to 32 globally expired rows using indexed
`FOR UPDATE SKIP LOCKED`. Expired metadata never influences admission. Physical
deletion depends on later traffic; during idle/disabled operation use existing
operational maintenance to invoke `npm run chat:content:cleanup`. Each invocation
deletes at most 1,000 expired rows, logs only the deleted count, and can be repeated
until drained. It introduces no worker or infrastructure. Define the maintenance
cadence in the deployment's existing operations; there is no idle-time deletion
timer. Disabling enforcement alone does not physically erase retained metadata.

Key/window/policy changes require coordinated rollout: mixed keys cannot recognise
each other's duplicates. Drain old writers, stop admission for the maximum old/new
window (up to 300 seconds), clean expired metadata, install matching configuration
on every instance, then resume. Do not delete active metadata to bypass live limits.
Newly enabled enforcement starts its accepted-message history at enablement; it
does not scan or fingerprint previously stored message history.

## Client, observability and privacy

Only five allowlisted rejection codes and generic wording reach the client.
Content rejection is distinct from uncertain persistence; the existing bounded
rejected-message recovery preserves original and newer text. Cooldown expiry never
sends automatically. A duplicate pause applies to equivalent text; editing to a
different message permits a new explicit send. Burst and HTTP request cooldowns
remain account-wide. The composer keeps only one bounded duplicate pause and the
server remains authoritative for all other content and concurrent devices.
Existing Enter, Shift+Enter, IME, mobile, keyboard and accessible
status handling remain in the composer. No policy phrases or fingerprints cross
the API, realtime or tab channel. Server counters expose fixed low-cardinality
enforcement outcomes via `chatContentMetrics()`; they count decisions, not final
delivery. With the existing `OPERATIONAL_METRICS_ENABLED=true`, the existing web
process metrics sampler logs these fixed counters under `chatContent`; there is
no new timer or logging platform. They reset on process restart. No message, contact, phrase, key or
fingerprint values are logged. Counts are bounded and label sets are fixed.

## Deploy and rollback

Apply `npm run db:migrate` through the established migration procedure before
enabling spam. Deploy this build to **all** Railway web writers with flags false,
confirm readiness and existing chat behaviour, install the shared secret and
reviewed configuration, then enable independently and consistently. Old writers
must be drained before enforcement is relied upon. No production change was made
as part of implementation. Restricted realtime roles need no new table permission.
If the web database principal uses explicit grants rather than owning the schema,
grant it SELECT, INSERT, DELETE and column-only `UPDATE("messageId")` on
`chat_room_content_acceptance` in addition to its existing canonical grants.
PostgreSQL requires an UPDATE privilege for row locking. Migration 035 rejects
actual metadata UPDATEs, including primary-key changes. The earlier claim that
UPDATE was unnecessary was incorrect; see the [019A correction](ts-chat-019a-handover.md).
Never grant this metadata table to realtime or notification readers.

Rollback by setting both flags false on all writers, then rolling back application
code if needed. Keep migrations 034 and 035; do not edit historical migrations or drop active
message data. After the maximum window, run bounded cleanup to drain metadata.

## Validation evidence

Reviewed base: `6c43a95713775df7ac06cd57ebbc6d011ba9f637`, including TS-CHAT-018B.
Final validation used Node 24 and PostgreSQL/PostGIS 17-3.7 with guarded fictional
fixtures and normal database triggers. Browser tests used native Chromium
157.0.8103.79, the production web build, actual authentication and realtime.

| Command/check | Result |
| --- | --- |
| `npm test` | 3,145 passed, zero failed/skipped/cancelled on the final unchanged implementation |
| `npm run chat:test` | 1,456 passed; final standard suite also includes all these tests |
| `npm run chat:test:db` | 581 passed, zero failed/skipped/cancelled |
| Final targeted content database suite | 11 passed, including concurrent writes, rollback, expiry and maintenance |
| `npm run chat:test:content` | 35 passed |
| Operational metrics and telemetry focused suites | 23 passed |
| `npm run chat:test:content:browser` | 1 passed |
| `npm run chat:test:messages` | 9 passed |
| `npm run chat:test:reliability` | 1 passed |
| `npm run chat:test:moderation` | 21 passed |
| `npm run chat:test:safeguarding` | 1 passed |
| `npm run chat:test:safeguarding-alerts` | 1 passed |
| `npm run chat:typecheck`, application TypeScript, `npm run lint` | passed |
| `npm run build`, `npm run realtime:build`, `git diff --check` | passed |

The six final browser executions ran sequentially, exited naturally with code 0,
and released their web/realtime/browser fixtures. The new enabled-controls scenario
proves rejection before delivery, editable text and subsequent delivery, durable
duplicate enforcement after reload/across tabs, mobile keyboard use, and reporting
whose explanation contains a configured phrase. Previous safeguarding recovery,
privacy, removal and uncertain-send scenarios remain included.

Twenty independent concurrent cross-room attempts produced exactly eight accepts
and twelve typed burst rejections. Twenty equivalent same-room attempts produced
exactly three accepts and seventeen typed duplicate rejections. Unexpected SQL
errors are never counted as policy rejections. Final focused cross-room execution
took 593.09ms including rejected transactions on this machine. Indexed burst and
duplicate queries over 2,000 expired entries took 0.017ms and 0.038ms respectively;
both used the intended indexes. A 100-sample maximum-size/100-phrase detection run
measured median 2.138ms, p95 3.684ms and maximum 10.925ms. These observations do not
qualify production capacity or establish timing guarantees; no new timing gate exists.

Development evidence retains the corrected fixture/token and schema-inventory
failures. An initial parallel run exceeded an existing member-query performance
gate and a separate 90ms realtime test; subsequent qualifying runs passed without
that competition. The duplicate-edited-draft regression was red before correction
and green afterward. No assertion was weakened or test disabled. Ignored logs,
source fingerprints and command results are in `dist/ts-chat-019/`.

## Changed files and review

The 25 intended files cover the policy/enforcement modules, shared detection
normalisation, existing persistence/API/controller/transport and operational
sampler, migration 034 and its bounded cleanup script, configuration/examples,
package scripts and existing CI database coverage, focused/API/React/database/
browser/migration/metrics tests, README and the three relevant documents.
No historical migration, dependency, realtime protocol, notification policy or
production configuration was changed. The user's unrelated example-file edits
remain outside the commit. Independent review should focus on configuration
rollout/key consistency, literal/contact false positives, retention cadence and
the shared transaction lock ordering before production enablement.
