# TS-CHAT-019A corrective handover

Reviewed baseline: `18f7861a8e203f33ec917a2b0f29f62e22458edc`.
Branch: `feature/ts-chat-019-automated-spam-content-controls`; existing draft PR #14.
No production configuration or main-branch change is part of this correction.

## Findings and corrections

| Finding | Reproduction | Correction |
| --- | --- | --- |
| CHAT-R36 | Deployment test rejected the migration-source digest after 034 was added. | Ran supported `npm run deploy:manifest` against an owned disposable PostgreSQL fixture after adding 035. Generated catalogue includes acceptance table, four indexes, constraints, invoker guard and trigger. No fingerprints edited manually. |
| CHAT-R37 | Native PostgreSQL returned 42501 for the old SELECT/INSERT/DELETE-only role's locking query. | Column-only UPDATE(messageId) supports row locking; additive 035 rejects actual row UPDATEs. Canonical web preflight inventory and negative privilege fixtures cover the grant. |
| CHAT-R38 | Actual old cleanup examined and filtered all 10,000 unexpired rows. | Shared production SQL fixes a stable database statement_timestamp boundary, bounded indexed candidates and SKIP LOCKED. Native timestamp qualification also prevents allowance ordering by its text projection. |
| CHAT-R39 | Enabled student contact policy allowed a synthetic email followed by !. | Trim only common sentence/quotation boundaries around email tokens; preserve local-part punctuation, original content and existing educational exceptions. |

The old failed workflow's application job succeeded. Database-and-smoke failed
preflight; seed and smoke were skipped, then always-run cleanup had no created
dataset to prove ownership of. No safety guard or CI step was removed. A normal
owned seed/smoke/cleanup lifecycle is validated below; absence of ownership must
continue to fail closed rather than clean arbitrary schemas.

## Permission matrix and deployment

| Principal | Acceptance metadata privileges |
| --- | --- |
| Web | SELECT, INSERT, DELETE; column-only UPDATE(messageId) |
| Maintenance | SELECT(messageId, expiresAt), DELETE, UPDATE(messageId) |
| Realtime, push, email and unrelated readers | None |

Retain existing schema USAGE and canonical application grants. No ownership,
superuser, broad UPDATE or SECURITY DEFINER capability is introduced. Migration
035 is SECURITY INVOKER, pins search_path and revokes PUBLIC execution. Row locks
do not execute its UPDATE trigger; actual updates, including no-op PK updates,
raise 42501. Unprivileged timestamp/fingerprint changes fail privilege checks.

Apply 034 and 035 with the established migration owner, then reviewed grants
before corrected writers. Run deployment preflight with actual runtime principals.
See [operator SQL and maintenance procedure](chat-production-deployment.md#content-metadata-grants-and-retention-ts-chat-019a).
No automatic grants or production changes occur here.

Rollback by disabling both controls consistently and draining writers before an
application rollback. Retain 034/035 and existing metadata. After the maximum
configured window run bounded maintenance cleanup. Keep locking grants while any
cleanup-capable writer remains; never disable integrity checks as rollback.

## Query plans, bounds and concurrency

Old 10,000-unexpired fixture: volatile clock_timestamp predicate was a filter;
10,000 rows removed by filter, zero returned. Corrected actual selection:
Index Only Scan on chat_content_expiry with Index Cond
`expiresAt <= statement_timestamp()`, followed by bounded identifier lookup and
LockRows. Observed zero rows removed by filter and zero returned; 0.026ms in the
focused run. These timings are observations, not hardware-specific test gates.
Both SQL paths import the same shared module; inline limit remains 32,
maintenance limit 1,000. The final expiry condition also guards deletion.

Actual allowance SQL retains acceptedAt::text in its result, but explicitly orders
by the native a.acceptedAt column. Representative varied-fingerprint fixtures use
chat_content_burst and chat_content_duplicate without Sort (0.039ms and 0.029ms
observed). No enable_seqscan manipulation is used.

Permanent fixtures cover 10,000 unexpired records, ten expired records, another
2,240 expired records, independent cleanup connections, locked earliest rows,
bounded repeated drains and unchanged unexpired identifiers. The locked-head run
removed 27 distinct rows across three concurrent operations, each at most 32;
2,213 remaining expired records drained in batches at most 1,000. A locked head
may reduce throughput until its holder releases, deliberately bounding candidate
work rather than scanning arbitrary locked populations. No global lock or worker
is added. Physical retention still needs traffic or established maintenance.

Native LOGIN principals independently verify current_user, nonownership and no
superuser/createdb/createrole/bypassrls attributes. Tests cover rollback on missing
locking privilege, a subsequent accepted UUID and replay, immutable rows,
restricted maintenance CLI, concurrent acceptance and maintenance, reader denial,
and disabled sends with metadata SELECT revoked (any production metadata query
would therefore fail).
Twenty restricted cross-room attempts yield exactly 8 accepts/12 typed burst
rejections; twenty duplicates yield exactly 3 accepts/17 typed duplicate
rejections. Owner-path regressions independently retain both exact outcomes and
induced transaction-failure rollback. Unexpected SQL errors are never counted as
policy rejections.

## Contact-policy coverage

Twenty synthetic email sentences span 3 policies, 5 authoritative roles and both
feature states (600 decisions). Cases include ASCII/typographic quotes, whitespace,
full stops, commas, !, ?, :, ;, brackets, repeated punctuation, plus tags and
meaningful internal punctuation. False-positive cases cover reserved example
and .test domains, decorators, operators, decimals, maths and classroom text.
Existing phone, invitation, Unicode, phrase and maximum-size tests remain.
No DNS, requests, dependencies or body rewriting is introduced.

Browser regression observes safe CONTENT_CONTACT/400 for punctuation-terminated
contact text, unchanged sequence/read state/acceptance count and private
notification state, no stored message or peer rendering, editable draft and
corrected subsequent delivery. A forged client role is rejected. An authorised
moderation report containing the same fictional contact evidence remains valid.
Existing safeguarding browser suites retain their separate authorised workflows.

## Validation evidence

Local command results, counts and cleanup evidence are recorded below. All
executions are complete. Red/green logs and source fingerprints remain ignored in
`dist/ts-chat-019a/validation-ledger.jsonl`. Initial database reproduction also
retains a fixture setup timeout; batching fictional message creation fixed that
setup without disabling triggers. An initial all-identical fingerprint plan fixture
selected the burst index; varied fingerprints exercise the selective duplicate
index. Neither production assertions nor planner safety were weakened.


| Local validation | Result |
| --- | --- |
| `npm run deploy:manifest` | Generated from final 034/035 migrations in the owned fixture |
| Final deployment preflight including negative fixtures | 82 passed |
| `npm run chat:test:db` | 583 passed; includes both corrective tests and existing content/concurrency/rollback suites |
| `npm test` | 3,147 passed in the broad run; includes the chat unit suite |
| Final `npm run chat:test:content` | 38 passed after bounded trimming self-review; includes 600 policy-matrix decisions |
| `npm run chat:typecheck`, `npm run deploy:typecheck` | Passed |
| `npm run lint` | Passed; final changed policy files also checked below |
| `npm run build`, `npm run realtime:build` | Passed on final runtime source |

The broad database run's global fingerprint records browser-test edits made while
it ran; database tests and production SQL were unchanged during that execution.
The broad unit run began before the final equivalent bounded trimming adjustment;
its affected policy suite was rerun successfully afterward. Final production
build and browser executions use the bounded scan. CI checks the exact pushed
commit; its final job results and URL are recorded on the existing PR.

## Remaining limitations

Contact matching remains a conservative ASCII-email/selected-phone detector, not
complete safeguarding protection; obfuscated and unusual formats can still be
missed and phone-shaped educational identifiers can be false positives. Existing
reserved-domain exceptions remain intentional. Controls stay disabled by default.
Query timings describe this disposable PostgreSQL/PostGIS 17 fixture, not a
production capacity guarantee. Cleanup is bounded and conservative around locks;
idle physical retention needs the established maintenance schedule. No production
rollout, migration, grants or infrastructure changes were executed.

## Corrective file inventory

- Migration: `db/migrations/035_chat_room_content_metadata_integrity.sql`.
- Production: `src/lib/chat-rooms/content-enforcement.ts`,
  `src/lib/chat-rooms/content-policy.ts`, `shared/server/chat-content-sql.mjs`,
  `shared/server/chat-content-sql.d.mts`, `scripts/cleanup-chat-content.mjs`.
- Deployment: `scripts/deployment-manifest.json`,
  `shared/server/deployment-permissions.ts`, `.github/workflows/verify.yml`.
- Tests: `tests/chat-content-policy.test.ts`,
  `tests/integration/chat-content-controls.test.ts`,
  `tests/integration/chat-content-corrections.test.ts`,
  `tests/integration/chat-migration.test.ts`,
  `tests/integration/deployment-preflight.test.ts`,
  `tests/browser/chat-content-controls-browser.test.ts`.
- Documentation: this file, `docs/ts-chat-019-handover.md`,
  `docs/chat-rooms.md`, `docs/chat-production-deployment.md`.

The unrelated existing `.env.example` edit is preserved and excluded. Historical
migrations are unchanged. No dependency, feature-default, production flag,
realtime protocol or unrelated UI change is included.

## Final browser executions

| Command | Passed | Approximate elapsed seconds |
| --- | ---: | ---: |
| `npm run chat:test:content:browser` | 1 | 23 |
| `npm run chat:test:messages` | 9 | 33 |
| `npm run chat:test:reliability` | 1 | 145 |
| `npm run chat:test:moderation` | 21 | 75 |
| `npm run chat:test:safeguarding` | 1 | 32 |
| `npm run chat:test:safeguarding-alerts` | 1 | 29 |

All six executions used the final production build, actual authenticated native
Chromium 157.0.8103.79 and owned PostgreSQL/realtime services. All 34 tests passed,
with zero failures/skips/cancellations and natural exit code 0. Shutdown evidence
records empty service pools, stopped listeners and released scheduler resources.
The reliability run delivered 120 messages over 60 seconds, preserved private
state, recovered from a genuine 55-second cooldown, and ended with zero gaps or
duplicates. It retained unchanged production HTTP budgets.

`npm test` includes `tests/chat-*.test.ts`, so it covers `npm run chat:test`.
`chat:test:db` includes both content integration files, so their successful broad
execution covers the requested focused integration command without duplicating
unchanged expensive suites.

## Performance lifecycle and final cleanup

`npm run perf:seed:small`, the existing correctness `npm run perf:smoke` workload
and `npm run perf:cleanup` all exited 0. The owned fixture held 100 users,
200 conversations and 2,000 initial private messages. Smoke authenticated and
connected all 10 configured clients, ran the requested 1 message/second for five
steady seconds and reported success with unchanged runtime/source fingerprints.
Total controller duration was 52.63 seconds, including real authentication and
service setup. No external notification provider was called. Output and teardown
proof remain in ignored `dist/performance/ts-chat-019a-smoke/` and the ticket ledger.

This confirms normal cleanup succeeds when the guarded seed has established
ownership. The earlier workflow's skipped seed explains its secondary cleanup
failure; performance database safety and the always-run CI cleanup step remain
unchanged.

Final policy-file ESLint and `npm run chat:typecheck` passed after bounded
trimming. The final resource audit ran twice: zero fixture/user schemas, temporary
roles, other client connections, unexpected databases, prepared transactions or
replication slots in the three base databases. The fourth owned performance
database was separately verified empty of fixture schemas/clients and removed
after normal cleanup. Its generated credentials were removed and the prior local
performance pointer restored. Only this ticket's container, one exclusive volume
and private database configuration were removed. Five pre-existing containers,
four volumes and the user's development database were preserved; owned ports
were rebound successfully. All validation is complete locally; exact final-commit
GitHub Actions results are linked from draft PR #14 after push.

Final working-tree and staged `git diff --check` both passed. No local validation requirement remains outstanding.
