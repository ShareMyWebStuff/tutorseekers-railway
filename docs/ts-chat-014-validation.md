# TS-CHAT-014 local command validation evidence

All 36 latest required command families completed naturally with exit 0. Counts include parent tests and overlap across families; they are not unique requirements. No failed, skipped or cancelled record is counted as a pass. This is local evidence, not GitHub Actions. See [coverage](ts-chat-014-coverage.md) and [the handover](ts-chat-014-handover.md) for final repetitions, exact targets, retained failures and cleanup.

The earlier broad npm test and full chat-database runs are retained evidence from their recorded source epochs; they are not described as exact-final-source runs. The affected author-lock PostgreSQL family passed 54/54 separately. After the final realtime revision-progress and actual-view receipt correction, the complete realtime suite passed 804/804, natural exit 0 in 51.696s (`final-progress-corrections-1-realtime-test`), followed by current affected types/builds, moderation benchmark6 and the three final native runs. Unaffected required families were not repeated merely to inflate totals. Local evidence is separate from later exact-commit GitHub Actions.

| Command | Records passed / total | Seconds | Retained actual invocation |
| --- | ---: | ---: | --- |
| `npm run lint` | — | 29.937 | `final-progress-corrections-1-lint` |
| `npm run chat:typecheck` | — | 12.989 | `final-progress-1-chat-typecheck` |
| `npm run chat:check:locale` | — | 0.886 | `final-locale-1` |
| `npm run chat:test` | 1081/1081 | 113.041 | `corrected-chat-1-chat-test` |
| `npm run chat:test:db` | 484/484 | 232.125 | `final-scale-qualification-1-chat-test-db` |
| `npm run realtime:typecheck` | — | 8.369 | `final-progress-corrections-1-realtime-typecheck` |
| `npm run realtime:client:typecheck` | — | 8.559 | `final-progress-1-realtime-client-typecheck` |
| `npm run realtime:test` | 804/804 | 51.696 | `final-progress-corrections-1-realtime-test` |
| `npm run realtime:test:db` | 98/98 | 42.079 | `final-integrated-1-realtime-test-db` |
| `npm run messaging:typecheck` | — | 9.425 | `final-progress-1-messaging-typecheck` |
| `npm run messaging:test` | 548/548 | 18.847 | `development-check-1-messaging-test` |
| `npm run messaging:test:db` | 269/269 | 186.672 | `development-check-1-messaging-test-db` |
| `npm run perf:typecheck` | — | 6.045 | `final-progress-1-perf-typecheck` |
| `npm test` | 2665/2665 | 206.319 | `final-scale-qualification-1-test` |
| `npm run realtime:build` | — | 2.854 | `final-progress-1-realtime-build` |
| `npm run build` | — | 13.302 | `author-lock-final-build-build` |
| `npm run chat:test:admin` | 17/17 | 76.485 | `corrective-browser-1-chat-test-admin` |
| `npm run chat:test:tutor` | 21/21 | 143.962 | `corrective-browser-1-chat-test-tutor` |
| `npm run chat:test:directory` | 23/23 | 97.584 | `regression-browser-1-chat-test-directory` |
| `npm run chat:test:membership` | 12/12 | 49.242 | `regression-browser-1-chat-test-membership` |
| `npm run chat:test:messages` | 9/9 | 38.344 | `regression-browser-1-chat-test-messages` |
| `npm run chat:test:live` | 12/12 | 81.376 | `regression-browser-1-chat-test-live` |
| `npm run chat:test:reliability` | 1/1 | 152.769 | `regression-browser-1-chat-test-reliability` |
| `npm run chat:test:occupancy` | 8/8 | 56.013 | `corrective-browser-final-1-chat-test-occupancy` |
| `npm run chat:test:typing` | 12/12 | 123.174 | `regression-browser-1-chat-test-typing` |
| `npm run chat:test:unread` | 20/20 | 108.329 | `regression-browser-1-chat-test-unread` |
| `npm run chat:test:notifications` | 16/16 | 43.791 | `regression-browser-1-chat-test-notifications` |
| `npm run realtime:test:browser` | 17/17 | 50.879 | `regression-browser-1-realtime-test-browser` |
| `npm run messaging:test:browser` | 20/20 | 88.737 | `regression-browser-1-messaging-test-browser` |
| `npm run messaging:test:live` | 54/54 | 497.865 | `final-private-live-qualification-1` |
| `npm run messaging:test:recovery` | 24/24 | 571.479 | `regression-browser-1-messaging-test-recovery` |
| `npm run messaging:test:typing` | 19/19 | 499.476 | `regression-browser-1-messaging-test-typing` |
| `npm run chat:test:moderation` | 21/21 | 73.054 | `qualification-moderation-browser-3` |
| `npm run chat:benchmark:moderation` | — | 152.952 | `final-moderation-benchmark-6` |
| `npm run chat:benchmark:unread` | — | 367.837 | `final-regression-unread-benchmark-1` |
| `npm run chat:benchmark:notifications` | — | 48.033 | `final-regression-notifications-benchmark-1` |

Resource-intensive final commands ran sequentially. Development native attempt8 overlapped type/lint and fixture setup and remains excluded from final qualification. The three final native runs independently verified identical current sources/build and complete cleanup. Earlier complete failures and controlled diagnostic exclusions remain retained; a focused diagnostic never substitutes for a complete command.

Latency thresholds were independently evaluated from actual distributions. The final moderation measurement is the selected post-fence-fix benchmark; older measurements remain historical. Git whitespace checks, reviewed staged changes, verified GitHub local/remote SHA, PR and Actions are separately recorded at delivery, without inventing post-commit facts here.
