# Group chat performance and scalability

TS-CHAT-031 • 23 December 2026 • local qualification

## 1. Executive summary

At 100 active connections both revisions sustained 4 sends/s for three minutes across both layouts. All 250 users were active at the next level. Five rooms sustained 6/s, but one busy room missed the one-second recipient objective. Reducing sequential permission reads cut that p95 from 1,449 to 1,070 ms. The revised service passed a 15-minute, 50-user soak with 900 commits, 1,800 reconciliations and ten recoveries. There was no confirmed message loss or duplication. Treat 50–100 users as staging candidates and 250 as partial. This does not establish a production limit.

## 2. Tested revision

The base application revision was `ca8958677aa09e68626dee860cad8bd061df22e0` (PR #25). The working copy included the instrumentation in this PR and an unrelated, preserved local environment example edit. Smoke, baseline, moderate and growth are pre-change measurements. Moderate2, growth2 and soak use the revised realtime lookup compiled from this PR. There are no migrations. Each run records its HEAD, dirty flag, production build ID and runtime digest. The controller checks compiled assets and source again after recovery. Raw reports remain private under `dist/performance`. Rebuilding or editing source mid-run invalidates a result.

## 3. Test environment

Windows, Intel Xeon W-2135 at 3.70 GHz, 12 logical CPUs, 63.7 GiB RAM, approximately 35 GB initially free, Node 24.10.0. PostgreSQL 17.12 with PostGIS 3.7 in dedicated local Docker, four CPUs, 3 GiB, 100 connection limit. Production Next.js, compiled realtime, generator and Docker shared a workstation. Direct loopback traffic excludes Railway networking, TLS termination, load balancing and external providers. Companion assurance uses a separate disposable Compose project and Chromium.

## 4. Application architecture

Better Auth sessions authenticate HTTP and Socket.IO. A room subscription delivers scoped hints. A recipient must fetch authoritative history to see message content. PostgreSQL locks protect sequence allocation and moderation decisions. Committed change notifications feed realtime listeners. Typing and occupancy have local state. Object storage, scanning and image processing have a separate worker path. Further detail is in the [realtime runbook](realtime/runbook.md).

## 5. Existing coverage

| Family | Boundary |
| --- | --- |
| `perf:seed:*`, `perf:plans`, `perf:report` and `perf:cleanup` | Synthetic private conversations, isolated schemas, PostgreSQL plans, reporting and ownership |
| `perf:smoke`, baseline through stretch, idle, history, recipient, sessions, notifications, resilience, reconnect and multi-instance | Primarily direct messaging using production HTTP and real Node socket clients. Browser coverage is separate in `perf:browser`. [Earlier results](realtime/performance-results.md) |
| `chat:benchmark`, contention, unread, notifications, moderation and member management | Group repositories, SQL and domain operations including specialised contention or sustained fixtures. They do not establish connected browser capacity |
| `perf:chat-typing` and continuous | Real manager, controlled clocks or timers and simulated subscriptions |
| `perf:chat-search`, replies and attachments | Isolated group database operations and projections. Attachment metadata plans are separate from live object storage |
| Chat browser and assurance suites | Chromium with actual application services, fictional sessions, moderation and dependency controls |

## 6. Additional coverage and reproduction

The consolidated command uses the existing parser, loopback guards, owner nonce, lease, migrations, seed helpers, prepared authentication, child watchdogs, histograms, plan sanitiser and cleanup. It creates a fresh schema per run and never needs a shared dataset pointer. The controller must run outside production and Railway. Use an isolated checkout without real environment files. Supply a unique loopback PostgreSQL container with a fresh test password, a dedicated `tutorseekers_performance_test` database and a privileged disposable fixture role. Set `PERF_DATABASE_URL` privately with explicit port, credentials and exact database name. For Docker telemetry set `PERF_TASK_CONTAINER_ID` to the full ID of the local harness container with its `codex.task=TS-RT-014` ownership label, one loopback port binding and a memory limit. See [isolation and safety](realtime/performance-testing.md). Leave the target HTTP and realtime ports free. Set `NEXT_PUBLIC_REALTIME_URL` before building. Disable real external integrations. Use a unique output path for every run.

```powershell
npm ci
npm run build
npm run realtime:build
$ports = @('--url','http://127.0.0.1:64532','--realtime-url','http://127.0.0.1:64533')
npm run chat:perf:qualification -- --level smoke @ports --output qualification/smoke
npm run chat:perf:qualification -- --level baseline @ports --output qualification/baseline
npm run chat:perf:qualification -- --level moderate @ports --output qualification/moderate
# Review the measurements and stop at saturation before increasing concurrency.
npm run chat:perf:qualification -- --level growth --high-load --max-users 250 @ports --output qualification/growth
npm run chat:perf:qualification -- --level soak @ports --output qualification/soak
npm run chat:test:assurance
```

The last command builds its own production bundle. Run it separately. Run `npm run perf:chat-replies` and `npm run perf:chat-attachments` with `CHAT_TEST_DATABASE_URL` pointing to a dedicated loopback `tutorseekers_chat_test` database. After an interrupted run use `npm run perf:cleanup -- --run <owned-run-uuid>` only after the owned clients exit. Remove only the disposable container you created. CI retains the original smoke and adds 10 seconds of group correctness checks in the same job. Performance thresholds are evaluated locally.

## 7. Datasets

| Profile | Registered | Platform + tutor rooms | Prior room messages |
| --- | ---: | ---: | ---: |
| Small | 100 | 6 + 10 | 1,200 |
| Medium | 1,000 | 6 + 100 | 25,000 |
| Large | 10,000 | 6 + 500 | 100,000 |

The original small direct seed supplies control identities. Additional adults use the same synthetic credential fixture. The connected cohort excludes blocked, restricted, underage and unverified tutor controls. Tutor rooms have varying membership, with a leave and re-admission outside the measured rooms. The six platform rooms include inactive members. Older pages are sequence history inserted at setup, without backdating. Live traffic adds replies, mentions, edits, reactions, bookmarks, pins and read state. Moderation and withdrawn or published attachment evidence use separate dedicated fixtures. This avoids filling the load database with large objects but does not reproduce years of accumulated moderation and file history.

## 8. Concurrency profiles

| Level | Users | Steady seconds | Offered sends/s | Seed |
| --- | ---: | ---: | ---: | --- |
| smoke | 10 | 30 | 1 | small |
| baseline | 50 | 120 | 2 | small |
| moderate | 100 | 180 | 4 | medium |
| growth | 250 | 180 | 6 | medium |
| load | 500 | 300 | 10 | large |
| extended | 1,000 | 300 | 15 | large |
| burst | 100 | 30 | 10 | medium |
| soak | 50 | 900 | 1 | small |

Levels above 100 require both `--high-load` and a separate `--max-users` ceiling. Duration and rate may be reduced for diagnostics. Optional stretch to 5,000 and the million-message dataset are outside the implemented group envelope. Default safeguards include 4 GiB minimum free, 2 GiB aggregate RSS, 512 MiB controller RSS, 25 concurrent action groups, sampled connection and database memory stops, and a maximum 5,000 scheduled sends. Partial runs, sustained failures or skipped work must be investigated before stepping up.

## 9. Methodology

Ramp at five connections/s. Warm subscriptions, visibility, first history and search per room. Exclude these, sign-in, seeding, independent persistence probes and recovery from steady latency. Alternate five distributed rooms and one popular room. Rotate one sender per tick with one offset secondary action, plus one or two rotating recipient reconciliations per committed send. Every fourth send is a reply and every thirteenth attempts a mention. Every tenth schedules an edit when available. Secondary slots cover history and pagination, reactions, read state, search, bookmarks, owner pin management in a separate tutor room and repository discovery. Other participants remain subscribed. This mix deliberately weights authoritative reads and sends. Binary processing runs separately.

Throughput counts acknowledged sends within the steady window verified against committed client IDs, divided by steady seconds. Late completions are drained and checked. Active counts are distinct scheduled senders or auxiliary actors, not all connections or simultaneous in-flight requests. Latency is measured with a monotonic clock. Percentiles use conservative 1 ms nearest-rank histogram bounds. Failed operations, timeouts and intentional 429s remain in the attempt counts and are separate from successful latency samples. A logical operation can involve multiple requests. Controllers validate room and content, exact recipient IDs, ownership, duplicate absence and database order across returned pages. One offline witness per phase must reconnect, restore its subscription, see an intervening commit and reach zero unread after marking read. A separate repeated client ID must return one persisted message.

Existing stricter targets apply, including 200 ms unread and 2 s p99 delivery. Other p95 objectives in ms are submission, reaction, bookmark and metadata 300, edit and pin 400, history, older and directory 500, search 750, monitor 250 and visibility 1,000. Unexpected failure rate must be below 1%. Any confirmed loss, cross-room exposure or duplicate is a correctness failure. PASS applies to measured scope. PARTIAL indicates a missed objective or incomplete evidence. FAIL indicates a failed check. RESOURCE LIMITED and NOT EXECUTED are not capacity claims.

## 10. Latency and throughput

D means five rooms and P means one. Moderate2 and growth2 repeat the same profiles with the optimised service. Numbered soak rows are successive cycles. Counts use users, seconds, messages and MiB. Send, visible and history are p95 ms. DB counts are sampled run connections. The visibility measurement ends at verified recipient data. Whole-run peak web/realtime RSS repeats on each row. Failures exclude rate limits and timeouts, which have separate columns. All observed limits at growth and growth2 were HTTP 429, five pin writes in D, six pin writes and one send in P per run. These were not automatically retried. The limits affected the concentrated owner actions. There were no other request failures in those runs.

| Profile | Reg | Conn/active | Ack/s window | msg/s | Send | Visible | History | OK/ops | 429/fail/timeout | Unexpected | Web/RT MiB | DB | Seen/expected | Check errors | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| smoke D | 100 | 10/10 | 15/15.0 | 1.00 | 67 | 183 | 46 | 53/53 | 0/0/0 | 0.00% | 235.5/108 | 13 | 15/15 | 0 | PASS |
| smoke P | 100 | 10/10 | 15/15.0 | 1.00 | 80 | 203 | 48 | 68/68 | 0/0/0 | 0.00% | 235.5/108 | 14 | 30/30 | 0 | PASS |
| baseline D | 100 | 50/50 | 120/60.0 | 2.00 | 54 | 184 | 49 | 535/535 | 0/0/0 | 0.00% | 297/213.7 | 14 | 240/240 | 0 | PASS |
| baseline P | 100 | 50/50 | 120/60.0 | 2.00 | 53 | 267 | 57 | 535/535 | 0/0/0 | 0.00% | 297/213.7 | 14 | 240/240 | 0 | PASS |
| moderate D | 1000 | 100/100 | 360/90.0 | 4.00 | 55 | 202 | 64 | 1588/1588 | 0/0/0 | 0.00% | 452.7/280.4 | 14 | 720/720 | 0 | PASS |
| moderate P | 1000 | 100/100 | 360/90.0 | 4.00 | 72 | 416 | 74 | 1588/1588 | 0/0/0 | 0.00% | 452.7/280.4 | 14 | 720/720 | 0 | PASS |
| moderate2 D | 1000 | 100/100 | 360/90.0 | 4.00 | 54 | 187 | 57 | 1588/1588 | 0/0/0 | 0.00% | 421.2/227.6 | 14 | 720/720 | 0 | PASS |
| moderate2 P | 1000 | 100/100 | 360/90.0 | 4.00 | 67 | 342 | 63 | 1588/1588 | 0/0/0 | 0.00% | 421.2/227.6 | 14 | 720/720 | 0 | PASS |
| growth D | 1000 | 250/250 | 540/90.0 | 6.00 | 68 | 319 | 80 | 2366/2371 | 5/0/0 | 0.00% | 478/362.1 | 14 | 1080/1080 | 0 | PASS |
| growth P | 1000 | 250/250 | 539/90.0 | 5.99 | 169 | 1449 | 130 | 2362/2369 | 7/0/0 | 0.00% | 478/362.1 | 18 | 1078/1078 | 0 | PARTIAL |
| growth2 D | 1000 | 250/250 | 540/90.0 | 6.00 | 61 | 252 | 64 | 2366/2371 | 5/0/0 | 0.00% | 423.3/370.4 | 14 | 1080/1080 | 0 | PASS |
| growth2 P | 1000 | 250/250 | 539/90.0 | 5.99 | 129 | 1070 | 141 | 2362/2369 | 7/0/0 | 0.00% | 423.3/370.4 | 18 | 1078/1078 | 0 | PARTIAL |
| soak D1 | 100 | 50/50 | 90/90.0 | 1.00 | 54 | 176 | 50 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 14 | 180/180 | 0 | PASS |
| soak P1 | 100 | 50/50 | 90/90.0 | 1.00 | 52 | 231 | 46 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 13 | 180/180 | 0 | PASS |
| soak D2 | 100 | 50/50 | 90/90.0 | 1.00 | 48 | 171 | 46 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 14 | 180/180 | 0 | PASS |
| soak P2 | 100 | 50/50 | 90/90.0 | 1.00 | 50 | 227 | 46 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 13 | 180/180 | 0 | PASS |
| soak D3 | 100 | 50/50 | 90/90.0 | 1.00 | 47 | 170 | 46 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 14 | 180/180 | 0 | PASS |
| soak P3 | 100 | 50/50 | 90/90.0 | 1.00 | 53 | 230 | 50 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 13 | 180/180 | 0 | PASS |
| soak D4 | 100 | 50/50 | 90/90.0 | 1.00 | 50 | 167 | 47 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 14 | 180/180 | 0 | PASS |
| soak P4 | 100 | 50/50 | 90/90.0 | 1.00 | 50 | 223 | 47 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 13 | 180/180 | 0 | PASS |
| soak D5 | 100 | 50/50 | 90/90.0 | 1.00 | 50 | 169 | 43 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 14 | 180/180 | 0 | PASS |
| soak P5 | 100 | 50/50 | 90/90.0 | 1.00 | 51 | 228 | 49 | 410/410 | 0/0/0 | 0.00% | 291.8/218.3 | 13 | 180/180 | 0 | PASS |

Load (500), extended (1,000), optional stretch (5,000), burst and optional million-message history are **NOT EXECUTED**. Staging stopped at the popular-room latency limit. The 250-user layouts sustained 1,079 verified messages in 180 seconds at the offered 6/s. The popular room exceeded the latency objective. At 100 users both layouts sustained 4/s without limits. A pilot with 10 connections and ten steady seconds checked 10 commits and 15 recipient observations. Earlier fixture attempts hit the deferred owner constraint and a membership generation guard. A pilot pin mutation received HTTP 400 because a moderator lacked the required owner revision. The corrected fixture uses a tutor owner in a separate tutor room. Failed pilots do not contribute to the qualification statistics.

### Samples and tails

Each cell gives n / p50 / p95 / p99 in ms. `submission` includes replies and mentions. `read` includes fetching a token and updating if needed. `pins` includes owner scope and selection. `directory` is repository discovery. `occupancyAck` is a navigation probe outside steady state. Optional notification observations include only those present by reconciliation. Soak shows the first and last equivalent windows. Full intervals and extrema are in private `group.json` files.

| Operation | smoke D | smoke P | baseline D | baseline P | moderate D | moderate P | moderate2 D | moderate2 P | growth D | growth P | growth2 D | growth2 P | soak D1 | soak P1 | soak D5 | soak P5 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| submission | 15/45/67/67 | 15/44/80/80 | 120/43/54/58 | 120/41/53/57 | 360/41/55/63 | 360/48/72/92 | 360/39/54/65 | 360/45/67/84 | 540/51/68/79 | 539/46/169/226 | 540/47/61/73 | 539/45/129/193 | 90/42/54/69 | 90/40/52/55 | 90/39/50/62 | 90/39/51/60 |
| submit | 10/44/67/67 | 10/43/48/48 | 83/42/52/72 | 83/41/48/52 | 249/40/49/54 | 249/47/69/80 | 249/39/47/55 | 249/45/64/79 | 374/50/65/78 | 373/46/177/233 | 374/47/59/72 | 373/44/132/185 | 62/41/50/55 | 62/39/46/49 | 62/39/44/62 | 62/39/46/60 |
| reply | 4/46/49/49 | 4/49/51/51 | 28/44/52/54 | 28/42/49/49 | 83/42/49/55 | 83/49/75/101 | 83/40/46/56 | 83/43/69/92 | 125/51/67/75 | 125/46/144/220 | 125/47/59/73 | 125/46/99/193 | 21/43/54/69 | 21/41/45/45 | 21/41/48/48 | 21/40/46/49 |
| mention | 1/56/56/56 | 1/80/80/80 | 9/52/58/58 | 9/53/67/67 | 28/56/65/65 | 28/65/98/101 | 28/53/65/72 | 28/55/67/76 | 41/63/79/83 | 41/74/146/209 | 41/58/71/76 | 41/68/154/248 | 7/51/60/60 | 7/52/55/55 | 7/50/61/61 | 7/51/55/55 |
| suggest | 1/47/47/47 | 1/45/45/45 | 9/36/42/42 | 9/35/39/39 | 28/35/43/44 | 28/43/51/55 | 28/34/43/53 | 28/39/52/55 | 41/45/60/70 | 41/42/120/144 | 41/43/55/64 | 41/41/76/116 | 7/36/41/41 | 7/34/38/38 | 7/33/39/39 | 7/34/37/37 |
| roomHint | 15/100/120/120 | 30/110/150/150 | 240/109/121/129 | 240/148/211/233 | 720/120/144/156 | 720/163/331/406 | 720/109/131/140 | 720/155/269/307 | 1080/169/249/305 | 1078/666/1334/1461 | 1080/147/191/206 | 1078/481/963/1033 | 180/103/116/121 | 180/133/175/193 | 180/98/112/125 | 180/133/175/202 |
| reconcile | 15/41/48/48 | 30/45/67/67 | 240/44/58/82 | 240/52/64/75 | 720/49/61/70 | 720/62/87/108 | 720/47/56/67 | 720/57/74/91 | 1080/59/77/91 | 1078/141/214/246 | 1080/54/67/77 | 1078/119/164/180 | 180/44/54/63 | 180/50/61/76 | 180/43/50/78 | 180/49/59/68 |
| visibility | 15/150/183/183 | 30/167/203/203 | 240/161/184/228 | 240/211/267/285 | 720/175/202/217 | 720/230/416/478 | 720/163/187/203 | 720/218/342/379 | 1080/234/319/374 | 1078/829/1449/1602 | 1080/208/252/274 | 1078/604/1070/1168 | 180/153/176/196 | 180/192/231/244 | 180/151/169/201 | 180/188/228/246 |
| notification | 15/90/126/126 | 30/91/120/120 | 240/91/109/122 | 240/92/105/115 | 720/92/113/118 | 703/101/128/151 | 720/92/108/125 | 674/99/125/138 | 1080/102/123/134 | 1040/126/230/293 | 1080/101/116/127 | 1034/123/183/234 | 180/90/111/118 | 180/93/100/107 | 180/91/104/113 | 180/93/106/108 |
| unreadHint | 15/99/119/119 | 30/101/130/130 | 240/101/112/123 | 240/102/110/114 | 720/102/114/120 | 658/111/137/157 | 720/95/111/121 | 664/106/128/145 | 1080/110/128/143 | 1055/126/204/294 | 1080/106/120/134 | 1048/122/179/225 | 180/99/109/116 | 180/96/105/116 | 180/93/104/114 | 180/99/111/117 |
| typingAck | 15/2/2/2 | 15/2/2/2 | 120/2/2/2 | 120/1/2/2 | 360/1/2/3 | 360/2/3/4 | 360/1/2/2 | 360/1/2/3 | 540/2/3/6 | 540/3/13/18 | 540/1/2/4 | 540/2/12/17 | 90/2/2/10 | 90/1/2/2 | 90/1/2/2 | 90/1/2/2 |
| occupancyAck | 10/2/3/3 | 10/1/2/2 | 50/2/3/13 | 50/1/2/4 | 100/2/4/5 | 100/2/5/6 | 100/2/3/4 | 100/2/2/3 | 250/2/5/7 | 250/2/6/20 | 250/2/6/8 | 250/2/5/13 | 50/2/4/5 | 50/2/2/5 | 50/1/2/3 | 50/1/2/2 |
| history | 5/43/46/46 | 5/44/48/48 | 43/41/49/59 | 43/47/57/76 | 131/51/64/73 | 131/53/74/91 | 131/48/57/67 | 131/49/63/90 | 197/55/80/101 | 197/54/130/202 | 197/48/64/91 | 197/52/141/160 | 33/42/50/59 | 33/42/46/121 | 33/41/43/49 | 33/42/49/51 |
| older | 1/42/42/42 | 1/42/42/42 | 11/36/42/42 | 11/39/51/51 | 33/39/48/50 | 33/52/78/79 | 33/38/43/48 | 33/47/68/71 | 49/50/63/71 | 49/51/87/184 | 49/49/62/65 | 49/49/103/124 | 8/37/41/41 | 8/35/47/47 | 8/39/42/42 | 8/42/48/48 |
| read | 2/66/77/77 | 2/69/73/73 | 11/65/95/95 | 11/68/117/117 | 33/76/94/98 | 33/76/109/140 | 33/71/82/91 | 33/74/91/94 | 49/80/106/110 | 49/73/224/263 | 49/70/108/121 | 49/70/122/148 | 8/66/76/76 | 8/61/67/67 | 8/60/62/62 | 8/60/64/64 |
| search | 2/39/41/41 | 2/40/40/40 | 11/39/53/53 | 11/43/60/60 | 33/48/59/76 | 33/51/90/93 | 33/48/66/79 | 33/48/55/68 | 49/49/66/88 | 49/51/134/160 | 49/42/56/66 | 49/50/124/186 | 8/39/63/63 | 8/38/43/43 | 8/39/41/41 | 8/46/57/57 |
| reaction | 3/69/82/82 | 3/67/73/73 | 22/71/91/94 | 22/70/87/88 | 65/78/93/102 | 65/76/100/128 | 65/73/100/115 | 65/74/91/104 | 98/79/103/113 | 98/74/239/359 | 98/72/90/101 | 98/72/180/228 | 17/67/93/93 | 17/63/71/71 | 17/61/70/70 | 17/61/65/65 |
| bookmark | 1/91/91/91 | 1/68/68/68 | 11/60/96/96 | 11/67/75/75 | 33/72/96/128 | 33/72/95/95 | 33/66/79/90 | 33/70/86/92 | 49/75/95/103 | 49/69/233/294 | 49/67/86/94 | 49/65/166/200 | 8/63/71/71 | 8/57/65/65 | 8/58/68/68 | 8/57/60/60 |
| pins | 1/71/71/71 | 1/50/50/50 | 11/47/63/63 | 11/49/69/69 | 33/54/70/77 | 33/52/72/84 | 33/52/66/80 | 33/50/64/66 | 49/54/63/70 | 49/51/115/172 | 49/49/59/62 | 49/49/71/121 | 8/46/50/50 | 8/44/56/56 | 8/43/50/50 | 8/43/45/45 |
| pinUpdate | 1/42/42/42 | 1/36/36/36 | 11/35/40/40 | 11/33/39/39 | 33/36/47/60 | 33/38/57/60 | 33/34/40/48 | 33/38/53/53 | 44/39/51/62 | 43/36/94/136 | 44/41/49/51 | 43/35/45/91 | 8/34/38/38 | 8/31/35/35 | 8/31/33/33 | 8/30/38/38 |
| edit | 2/42/45/45 | 2/39/50/50 | 12/39/46/46 | 12/39/44/44 | 36/38/58/73 | 36/45/100/124 | 36/37/45/54 | 36/40/79/81 | 54/49/64/77 | 54/43/89/119 | 54/38/48/55 | 54/43/142/159 | 9/38/44/44 | 9/36/43/43 | 9/40/43/43 | 9/36/42/42 |
| directory | 1/15/15/15 | 1/15/15/15 | 11/14/18/18 | 11/15/18/18 | 32/15/24/34 | 32/15/29/40 | 32/15/18/19 | 32/14/19/19 | 49/16/23/26 | 49/14/21/31 | 49/13/17/20 | 49/14/18/20 | 8/14/17/17 | 8/13/17/17 | 8/14/14/14 | 8/13/14/14 |
| monitor | 3/3/5/5 | 3/3/4/4 | 12/3/4/4 | 12/3/4/4 | 18/3/5/5 | 18/3/4/4 | 18/3/6/6 | 18/3/4/4 | 18/3/4/4 | 18/3/5/5 | 18/3/4/4 | 18/3/4/4 | 18/3/4/4 | 18/3/4/4 | 18/3/4/4 | 18/3/4/4 |
| schedulerLag | 15/7/15/15 | 15/9/15/15 | 120/7/15/15 | 120/7/14/15 | 360/8/15/16 | 360/2/7/9 | 360/7/14/16 | 360/1/4/13 | 540/1/6/8 | 540/1/6/10 | 540/1/4/9 | 540/1/4/6 | 90/9/15/15 | 90/7/14/15 | 90/8/15/16 | 90/8/15/16 |
| controllerPoolAcquire | – | – | – | – | – | – | 18/1/1/1 | 18/1/1/1 | – | – | – | – | 18/1/1/1 | 18/1/1/1 | 18/1/1/1 | 18/1/1/1 |

## 11. PostgreSQL

Warm `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` execution in ms on intentionally narrow probes, distinct from the complete application endpoint timings. Last columns show n / p50 / p95 / p99. Commit measures repository call through transaction completion with three waves of four contending writers, including pool acquisition. It does not isolate WAL flush time. Reconnect includes a new ticket, subscription, scope and authoritative history.

| Run | Current | Older | Member | Sequence | Unread | Discovery | Contended commit | Reconnect + history |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| smoke | 0.091 | 0.066 | 0.023 | 0.052 | 0.078 | 0.055 | 12/32/68/68 | 2/94/119/119 |
| baseline | 0.069 | 0.07 | 0.021 | 0.034 | 0.056 | 0.053 | 12/39/74/74 | 2/106/108/108 |
| moderate | 0.04 | 0.072 | 0.023 | 0.042 | 0.108 | 1.042 | 12/39/80/80 | 2/118/144/144 |
| moderate2 | 0.039 | 0.064 | 0.018 | 0.044 | 0.103 | 1.742 | 12/35/66/66 | 2/101/115/115 |
| growth | 0.039 | 0.095 | 0.024 | 0.046 | 0.119 | 1.766 | 12/43/90/90 | 2/121/144/144 |
| growth2 | 0.053 | 0.064 | 0.019 | 0.039 | 0.101 | 1.64 | 12/40/94/94 | 2/115/134/134 |
| soak | 0.068 | 0.066 | 0.021 | 0.029 | 0.056 | 0.053 | 12/36/71/71 | 10/102/117/117 |

At 25k history the original growth probe used the room and sequence index for the latest 50, with seven hits. Older history used a bitmap scan with a 32 KiB sort. Membership used the identity index. The lock probe used the room primary key. Unread counted a bounded room range and directory discovery examined the public-room index then sorted by name. No temporary writes in these plans. The small fixture sometimes favoured scans or bitmap and sort over an ordered index. No evidence here supports another index. The plan for a point lock in isolation cannot show a contended wait. The five-second samples can miss short lock or connection waits. Pool depth and active counts are direct observations, with checkout time measured only on the controller in the soak.

The separate 1,000-member attachment benchmark (7,500 prior text messages plus 5,000 attachment metadata rows) returned 50 rows. Single observations in ms were 28.01 current, 26.05 older, 35.49 reconcile, 1.62 metadata and 16.88 authorisation. Its filename plan used search GIN, revision, block, moderation and filename indexes and took 21.66 ms with 25,689 hits. Recheck that candidate expansion with longer histories. Canonical reply n=30 median 20.71 and p95 30.99 ms. See also the steady search, edit, reaction, bookmark, quote, mention and pinned paths. Standalone edit history and all moderation combinations did not receive independent plan series.

## 12. Memory and CPU

Triples are web / realtime / controller. ¹Total membership rows across rooms. The first table includes setup, authentication, navigation and drain. Docker measurements are sampled for the whole database container, separate from Node.

| Run | Start UTC | Wall s | Members¹ | Hot members | Peak RSS MiB | Peak heap MiB | Peak external MiB | DB CPU %/MiB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| smoke | 00:16:59 | 59 | 318 | 91 | 235.5/108/343.9 | 116.9/23.4/100.5 | 9.1/3.6/16.3 | 12.8/314 |
| baseline | 00:18:09 | 159 | 334 | 91 | 297/213.7/375.8 | 141.8/72.3/120.5 | 16.5/6.2/15.8 | 70.6/345.3 |
| moderate | 00:21:22 | 258 | 2263 | 300 | 452.7/280.4/351.4 | 263.6/124.1/151.2 | 40.6/7.6/36.7 | 147.7/404.9 |
| moderate2 | 01:19:13 | 260 | 2263 | 300 | 421.2/227.6/317.5 | 231/81/130.8 | 38.5/7.4/29.8 | 177.3/277.7 |
| growth | 00:25:52 | 296 | 2754 | 300 | 478/362.1/418 | 273.9/181.5/201.8 | 53.6/6.3/54.3 | 184.4/479.8 |
| growth2 | 00:32:41 | 296 | 2754 | 300 | 423.3/370.4/415.8 | 231.9/179.1/196.6 | 37/6.2/54.4 | 217/484.1 |
| soak | 00:55:31 | 946 | 334 | 91 | 291.8/218.3/367.9 | 131.1/75.7/103.5 | 13.2/8.8/20.2 | 90.5/382.8 |

The next table uses steady windows only. CPU is peak interval percentage with 100 equal to one logical CPU. Loop is the maximum sampled interval p99, not a run percentile. Timer counts are process Timeout handles. Pending covers typing and occupancy. DB columns are sampled totals, active, lock waits and controller pool queue. Work is peak concurrent action groups. Counts of pushed typing and occupancy frames exclude navigation itself. Host timer granularity and loop sampling produce a floor near 32 ms here.

| Phase | RSS MiB | CPU % | Loop p99 ms | RT timers/pending | DB total/active/lock/queued | Work/skips | Typing/occupancy | Warm ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| smoke D | 235.5/108/235.3 | 30.8/6.2/15.6 | 36.5/34.9/36.5 | 21/1 | 13/1/0/0 | 2/0 | 28/10 | 426 |
| smoke P | 199.5/103.5/170.7 | 18.8/10.9/10.9 | 35.3/34.6/35.4 | 21/0 | 14/1/0/0 | 2/0 | 216/0 | 279 |
| baseline D | 285.3/157.9/288.2 | 32.8/15.5/34 | 42.3/35.7/46.8 | 61/1 | 14/1/0/0 | 2/0 | 1404/100 | 686 |
| baseline P | 297/213.7/215.2 | 25/29.3/21.9 | 35.5/36.3/35.5 | 61/1 | 14/1/0/0 | 2/0 | 4998/100 | 955 |
| moderate D | 377.2/237.3/259.8 | 47.9/54.4/29.7 | 36/35.7/35.9 | 111/1 | 14/1/0/0 | 2/0 | 5814/300 | 1028 |
| moderate P | 452.7/273.5/349.4 | 45.4/93.8/35.6 | 37.7/40.1/35.4 | 111/1 | 14/4/0/0 | 3/0 | 70290/300 | 1853 |
| moderate2 D | 363.3/215.2/244.4 | 42/34.2/29.5 | 47.2/37.5/35.6 | 111/5 | 14/1/0/0 | 2/0 | 3268/300 | 854 |
| moderate2 P | 421.2/227.6/310 | 46.8/73.4/28.2 | 51.2/46.3/35.7 | 111/2 | 14/5/0/0 | 3/0 | 52074/300 | 1841 |
| growth D | 449.6/287/355.9 | 53.1/84.3/37.2 | 36.6/39.6/41.1 | 261/2 | 14/5/0/0 | 5/0 | 51156/750 | 2320 |
| growth P | 478/356.1/413.1 | 65.5/99.6/48.5 | 50.7/63.7/33.9 | 261/2 | 18/4/0/0 | 12/0 | 188874/750 | 4887 |
| growth2 D | 421.7/287.8/324.8 | 65.4/81.2/45.3 | 35.7/38.3/35.7 | 261/2 | 14/6/0/0 | 4/0 | 45766/750 | 1828 |
| growth2 P | 423.3/361.7/411 | 53.1/103/39.1 | 36/56.6/33.9 | 261/2 | 18/4/0/0 | 9/0 | 175480/868 | 4633 |
| soak D1 | 282.5/128.5/186.7 | 23.3/9.4/18.6 | 36.1/35.7/35.1 | 61/1 | 14/1/0/0 | 2/0 | 846/150 | 629 |
| soak P1 | 287.5/213.5/214.7 | 20.3/23.2/17 | 35.3/37.6/35.2 | 61/0 | 13/2/0/0 | 2/0 | 2450/150 | 978 |
| soak D2 | 288.5/216.7/216.7 | 25/24.8/15.7 | 36.2/36.2/36.3 | 61/0 | 14/2/0/0 | 2/0 | 414/150 | 563 |
| soak P2 | 289.7/214.9/271.3 | 17/15.4/17.1 | 36.2/35.6/36 | 61/1 | 13/2/0/0 | 2/0 | 2548/150 | 896 |
| soak D3 | 290.3/217.2/275.2 | 21.8/12.4/32.8 | 36/35.4/35.7 | 61/0 | 14/1/0/0 | 2/0 | 360/150 | 613 |
| soak P3 | 290.8/215.2/273.5 | 20.2/12.3/18.6 | 35.7/35.2/35.7 | 61/2 | 13/1/0/0 | 2/0 | 2156/150 | 978 |
| soak D4 | 291.7/218/273.6 | 20.3/12.3/34.1 | 36.2/35.7/36.3 | 61/1 | 14/2/0/0 | 2/0 | 468/150 | 483 |
| soak P4 | 291.5/216.6/274.2 | 21.7/14.1/15.4 | 35.9/35.6/37.5 | 61/1 | 13/1/0/0 | 2/0 | 1666/150 | 976 |
| soak D5 | 291.7/218.3/276.1 | 20.2/14/18.8 | 35.6/35.5/36.1 | 61/0 | 14/2/0/0 | 2/0 | 360/150 | 588 |
| soak P5 | 291.8/216.3/276.2 | 18.8/10.9/17.2 | 35.7/36.1/36.4 | 61/1 | 13/1/0/0 | 2/0 | 2450/150 | 999 |

Web startup produced interval p99 spikes above one second while the production server initialised. These are outside steady measurements, and startup should be prewarmed before routing traffic. At growth the generator's popular-room scheduling p95 was 6 ms against 167 ms spacing, with zero skipped actions. The realtime service approached one busy core. One sampled interval showed a waiter on the five-slot pool. The PostgreSQL listener remained connected. Neither a saturated generator nor total PostgreSQL exhaustion is indicated.

## 13. Realtime interpretation

A room hint carries no message ID. The timer observes the next matching subscription change after a send begins, which can cover multiple writes. Unread hints can likewise coalesce. The notification timer matches the server message ID. Neither hint proves visibility. The recipient reconciliation timer includes the sender request, waiting for a hint and reading the authorised latest page. The witness must find the exact message once, in the correct room, as a non-author. Every sampled page is checked against database sequence order. The browser test separately measures a rendered participant view. At growth the controller reconciles two witnesses per send, not the entire room. Full browser fan-out could cost considerably more.

## 14. Browser performance

Chromium 157, authenticated real session, 1440 × 1000 desktop and a 320 × 640 mobile viewport. These are single observations in ms including Playwright and fixture overhead. They do not provide p95 estimates. The first pass used 55 prior messages. Its two separate account contexts did not put the test page in the background. That focus timing was discarded. The second used 125 messages and a sibling tab in the same context. It required native hidden state and history concealment, then waited for visible history and the connected indicator.

| Journey | First | Second |
| --- | ---: | ---: |
| Directory to named room | 403.84 | 437.47 |
| First visible latest message | 1,107.03 | 1,124.21 |
| History and live connection | 1,107.05 | 1,124.22 |
| Older button to visible historical text | 507.92 | 853.95 |
| Repository send to recipient article | 1,432.26 | 1,258.38 |
| Keyboard reply to visible text | 187.41 | 537.48 |
| Search to context control | 123.21 | 229.81 |
| Background return to live room | Unverified | 1,480.41 |
| Switch to another room | 757.65 | 1,108.97 |
| Published image send to preview control | 338.68 | 337.58 |
| Mobile preview to image | 152.61 | 181.52 |
| Authorised download through byte verification | 442.46 | 461.89 |

Second-pass thumbnails n=5, p50/p95/p99 50.61/59.57/59.57 ms. The browser counted 192 then 205 requests across the directory, room and navigation journey including assets. Each recorded six GETs ending in `/messages`. Reconnections, pagination and a room switch make repeated paths insufficient evidence of redundant requests. The room DOM grew from 911 to 969 then 1,821 to 1,879 elements in the respective tests. Long tasks numbered 21 and 37. Article counts were 55 then 125 both before and after the older action within each trial. Consequently the button timings cannot isolate a newly loaded page. The HTTP cursor tests measure real additional pages. Both switches left one article from the destination room. The original keyboard, draft, image withdrawal and mobile layout assertions passed. No UI or accessibility behaviour changed.

Browser assessment is **PARTIAL**. Both observed renders exceeded one second. They include author persistence and browser automation, unlike the steady API distribution. Capture rendering traces and a larger controlled sample with lower-powered devices before attributing this to a component or treating the API p95 as a user-interface guarantee.

The TS-CHAT-030 transient link and rate-limit notice failures did not recur in three consecutive isolated alert runs (32.52, 31.25, 31.42 s). An earlier setup attempt failed the loopback host guard before the browser journey. Matching the configured host to the build corrected that setup. The earlier timing cause remains unconfirmed. Behavioural assertions and deadlines are unchanged.

## 15. Attachment processing

Separate local MinIO and ClamAV experiment using the TS-CHAT-028 fixture. Harmless random PNGs were 49,456 and 1,231,704 bytes. Reservation through verified ready took 347.86 and 656.66 ms respectively. An additional 111,059-byte upload took 1,286.02 ms including a simulated scanner timeout and immediate controlled retry. The failed attempt waited 3.54 ms to claim. Retry availability is deliberately advanced in this isolated recovery fixture. No production retry, quota, AV or deadline setting changed.

| Operation | n | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| baseline | 5 | 26.23 | 31.98 | 31.98 |
| reserve | 3 | 31.25 | 36.13 | 36.13 |
| put | 3 | 19.17 | 28.75 | 28.75 |
| complete | 3 | 22.82 | 26.67 | 26.67 |
| queue | 3 | 3.30 | 14.62 | 14.62 |
| duringScan | 3 | 44.87 | 59.61 | 59.61 |
| av | 12 | 10.83 | 196.02 | 196.02 |
| metadata | 3 | 19.21 | 22.81 | 22.81 |
| ready | 2 | 347.86 | 656.66 | 656.66 |
| monitor | 3 | 3.25 | 3.74 | 3.74 |
| inspect | 3 | 20.94 | 133.42 | 133.42 |
| duringOutage | 1 | 28.60 | 28.60 | 28.60 |
| afterRecovery | 5 | 24.97 | 28.53 | 28.53 |
| cleanupProcess | 1 | 1506.48 | 1506.48 | 1506.48 |

Values are ms, nearest rank. Small samples show observations rather than population estimates. `complete` covers repository completion after object PUT. `queue` measures completion to successful worker claim with one active job. `av` includes source and derivative scan calls. `inspect` independently repeats image decoding, validation and resizing. `metadata` checks attachment status. `cleanupProcess` includes a fresh process and verified deletion. The single-worker experiment ran in the test process. The security browser uses isolated processing. There was no sustained file backlog.

Baseline and concurrent text use the same authorised repository send with a prepared context. Median text time rose from 26.23 to 44.87 ms under scanning. The outage send finished in 28.60 ms without waiting for the one-second scanner failure. After recovery the median was 24.97 ms. Text remained available. These observations cannot bound the effect of concurrent uploads or separate worker CPU contention on Railway.

A second assurance run used the same sizes. Median sends were 27.19 ms before processing, 33.27 during and 26.76 after. The controlled failure send took 23.10 ms. Small and medium readiness took 228.39 and 569.21 ms. The recovery sample took 1,267.37 ms.

## 16. Soak and recovery

The final 50-user run alternated ten 90-second windows at one message/s, plus ten offline sends and recoveries. All 900 steady sends, 1,800 witness checks and 4,100 measured operations succeeded. First to final popular p95 went from 52 to 51 ms submission and 231 to 228 ms visibility. Distributed visibility went from 176 to 169 ms. Controller checkout p95 stayed within 1 ms. Reconnect through history was 102/117/117 ms over ten samples. No lost commits, abandoned connections, duplicate, unexpected error, timeout or skipped work was observed.

Peak popular RSS in MiB moved from 287.5/213.5 to 291.8/216.3 for web/realtime. The controller rose from 214.7 to 276.2, largely in the first two cycles. Minimum sampled web heap stabilised near 80 MiB, realtime ranged from 18 to 23 MiB and controller from 49 to 54 MiB. Controller heap after explicit final GC was 51.8 MiB. Service GC was not forced. Runtime listeners held at 20/12. The realtime process recorded 27,804 session lookups, with up to 50 pending in sampled intervals, then zero at rest. Five seconds after disconnect it had zero active room work, sockets, subscriptions, typing sources and pending activity, and nine process timers. Web/realtime RSS remained around 290/214 MiB until exit. Both processes shut down gracefully, listeners released, watchdog stopped, lease released and schema removal succeeded. No sustained unbounded growth was demonstrated in this interval. Longer repeated cycles with heap profiling are needed to exclude slow leaks.

An earlier 900-second attempt is **FAIL** for validation. It completed 900 commits and 1,800 witness checks without errors, and both children exited and the schema was removed. Its controller discarded new room counters from IPC and failed the final assertion before runtime verification. The allowlist now retains the numeric counters. A fresh 10-second smoke with CI limits passed (10 connections, 10 commits, 15 witness checks, 39 operations) before repeating the entire soak. Only the verified repeat is in the main tables.

## 17. Confirmed bottleneck

**CHAT-R72 · P2 · realtime room-change permission checks · partially resolved.** In two 250-user popular-room trials the recipient p95 missed 1,000 ms. In the original trial the next scoped change alone reached 1,334 ms, while HTTP submission was 169 ms. The room manager queues per-session work, and each lookup previously made five successive reads before mute and visibility checks. Five connections serve these lookups alongside other room work. This delays the refresh that makes a new message visible. Coalescing does not eliminate the cost of rechecking distinct sessions. The paired trials support reducing round trips. They do not isolate the entire residual cost.

## 18. Implemented improvement

`realtime/src/notifications/room-store.ts` now reads session, room, actor and owner accounts, membership and bilateral block state in one metadata projection. It keeps the same repeatable-read transaction for posting mutes and message visibility, canonical read and send policy, expiry recheck, history floor, membership fence and block digest. No shared decision cache or broader grants. The account lookup uses the unique user-to-identity mapping and owner ID. The new regression checks cross-account sessions, owner self-deduplication, absent membership, both directions of blocking and expiry. Existing tests cover revocation, role changes, suspension, listener recovery and minimal grants.

## 19. Before and after

At 100 connections the same 4/s profile also passed after recompiling realtime. Distributed p95 visibility changed from 202 to 187 ms and popular p95 from 416 to 342 ms. Revised popular p50/p95/p99 visibility was 218/342/379 ms and submission 45/67/84 ms. Both 100-user trials completed 720 commits and 1,440 witness checks without rate limits.

| Same host, 250 users, 6 offered/s | Original p95 ms | Revised p95 ms |
| --- | ---: | ---: |
| Distributed recipient | 319 | 252 |
| Popular room hint | 1,334 | 963 |
| Popular recipient | 1,449 | 1,070 |
| Popular submission | 169 | 129 |
| Popular read | 224 | 122 |
| Popular reconciliation request | 214 | 164 |

The popular recipient p95 fell 26.2%. Both trials recorded 2,158 successful witness checks and the same limits. These are paired local runs with fresh synthetic identities. Repeat on staging with equivalent payloads, realistic database RTT and more witnesses. Investigate bounded multi-session reads and pool contention there before further changes. Any batch must preserve per-session authority, event ordering, immediate revocation and rejection of stale work.

## 20. Capacity recommendations

Resource envelopes below are starting points for **experiments**, in vCPU / GiB. They are not Railway plan requirements. Realtime needs a dedicated listener connection in addition to its pool. Budget all web pools, migrations, monitoring, worker and operational reserve against the database maximum. Observed connections include the test controller. The production mix will differ.

| Concurrent | Web | Realtime | PostgreSQL | Attachments and AV | Decision and monitoring |
| --- | --- | --- | --- | --- | --- |
| 50 | 1 / 1 | 1 / 1 | Test 2 / 3, web pool 10 and realtime 5 | One worker slot. Measure scanner separately with at least 3 GiB available for signatures and reload | Launch candidate after staging. Monitor queue age, free memory, delivery and disconnects |
| 100 | 1–2 / 1 | 1–2 / 1 | Test 2–4 / 3, retain pools and measure checkout | One slot initially. Track AV CPU, signature age and update peak | Test sustained popular-room load. Alarm on rising room pending work and loop delay |
| 500 | Start 2 / 2 | Profile 2 / 2 single instance first | Start with local 4 / 3 envelope, inspect plans and checkout before moving pools | Trial two slots only with scanner and quarantine headroom | Unverified. Resolve CHAT-R72 and repeat 250 before attempting 500. Measure listeners, lock waits and real browser fan-out |
| 1,000 | Trial 2–4 / 2–4 | Trial 2 / 2–4 with event-loop profiling | Reassess connection budget and WAL under load before raising limits | Size workers by files/s and p95 service time. Load-test concurrent AV requests and update overlap | Unverified. Require reconnect storm, moderation, large-history, pool saturation and soak tests |
| 5,000 | No defensible allocation yet | No validated topology | Model cumulative pools, active waiters, listeners and failover reserve | Establish isolated worker CPU, storage bandwidth and scanner throughput under actual file mix | Planning only. Split the generator from services and test staged cohorts, monitoring every instance |

## 21. Railway considerations

Keep a single realtime instance initially. The [multi-instance tests](realtime/production-readiness.md) cover durable private messaging recovery. They do not prove cross-instance room typing, presence, affinity or consistent admission changes. Adding CPUs may help other threads but does not parallelise a single Node event loop. Before adding instances verify reconnect routing, subscription revocation and shared event delivery with real authenticated clients. Avoid adding infrastructure solely on the basis of this workstation test.

In staging measure same-region database and object-store RTT, authenticated route latency, TLS, actual web pool checkout, notification lag, time to paint on lower-powered phones, reconnect during deployment, AV signature reload and cleanup backlog. Start investigating at repeated target misses, sustained CPU above 70% of allocated capacity, rising post-GC heap, persistent waiting checkouts or queue age beyond existing monitor warnings. Preserve safety limits and never trade permission checks for throughput.

## 22. Limitations

One host, short staged samples, sparse lock sampling and a small number of browser and file observations limit inference. A connected user may be idle. Measuring two recipients cannot demonstrate all-user rendered visibility or accessibility at scale. Sequencing and duplication assertions cover sampled pages and every generated client ID. Final unread convergence is checked for a reconnecting witness. Alert timing causation, multi-instance group behaviour, large data, production file throughput and long-term memory remain open. Private artifacts may contain machine details and ownership records. Do not publish them or use a prior private dataset as a shared target.

## 23. Release recommendation

Review the projection and qualification suite as a draft. Require green application, database-and-smoke and attachment-security jobs at the current PR head, review of the permission-sensitive change, then a controlled staging run at 50 and 100. Keep higher concurrency claims on hold. No automatic merge or deployment.

Local validation passed on Windows. Counts overlap where the full suite includes focused tests.

| Command or check | Result |
| --- | --- |
| `npm run lint`, `chat:typecheck`, `realtime:typecheck`, `realtime:client:typecheck`, `messaging:typecheck`, `deploy:typecheck`, `perf:typecheck` | PASS. Run named scripts with `npm run`. Changed files rechecked after test fixes |
| `npm run perf:test` | 158 passed. Initial timeout accounting changed the shared error category. Restored the HTTP category and added a separate deadline flag plus a stronger regression check |
| `npm test` | 3,597 passed, zero skipped or cancelled |
| `node --import tsx --test --test-concurrency=1 tests/integration/realtime-room-*.test.ts` | 32 passed against disposable PostgreSQL |
| `npm run chat:test:assurance` | 4 safeguarding, 4 storage, 2 monitoring, 1 Chromium. Both passes included `npm run build` and `npm run realtime:build` |
| `npm run chat:test:safeguarding` and `npm run chat:test:safeguarding-alerts` | 1 each on revised lookup. Includes restricted evidence, account separation and administrative decisions |
| `npm run perf:chat-replies`, `npm run perf:chat-attachments`, `npm run chat:perf:qualification` | See profile results above |
| `git diff --check` and staged check | PASS |

Both Compose projects were removed. All group schema cleanup receipts report removal. Before disposal both local databases had zero matching test schemas and the container had zero remaining client backends. The dedicated PostGIS container and its volume were removed. No production services, mail, push delivery or external load targets were used. No migration was needed. GitHub job results belong to the current PR run.

## 24. TS-CHAT-031A corrective qualification

The earlier results above describe TS-CHAT-031. The comparisons below use the reviewed revision `ee18598e0ecbea4762cb556e2e7ee1b8c949a897` on the same Xeon W-2135 workstation, Windows, 12 logical processors, 63.7 GiB, Node 24.10 and local PostgreSQL 17.12/PostGIS with four CPUs, 3 GiB and 100 connections. All runs used a production web build, compiled realtime service, fictional sessions, isolated schemas and loopback endpoints. The 250-user fixture has 1,000 registered accounts, 25,000 historical messages, 2,754 memberships and 250 independent connected sessions. Only the connected cohort is in the delivery denominator. D splits the cohort across five rooms and P places it in one room.

### CHAT-R72 investigation and correction

The reviewed 250 P result was 1,070 ms p95, including a 963 ms p95 generic wake. A separate instrumented run on the original algorithm reproduced the backlog. This diagnostic run **failed qualification**. The generator missed one paired send/auxiliary slot, its peak sampled interval event-loop p99 reached 216.8 ms and the server rate-limited 11 pin writes and one submission. D confirmed 1,080 observations on 540 commits and P confirmed 1,076 on 538. P submission, wake, reconciliation, visibility and read p95 were 205, 1,360, 267, 1,521 and 258 ms. The P visibility p99 was 1,912 ms. This noisier run is for diagnosis only.

The realtime process publishes numeric diagnostics only with a channel subscriber. Per-second samples capture arrival counts at the PostgreSQL handler, subscription dispatch, coalescing, queue age, checkout, SQL steps, transaction wall time and socket emission. The controller independently times HTTP submission, repository persistence controls, generic wake, exact reconciliation and read progress. No subtraction across process clocks. Database commit to notification arrival cannot be isolated from these counts. Query durations include driver and network costs. Stage percentiles do not add to end-to-end percentiles.

| Original instrumented stage | D | P |
| --- | ---: | ---: |
| Mean enqueue to start, ms | 124.91 | 1280.60 |
| Mean checkout, ms | 0.31 | 0.60 |
| Mean read transaction excluding checkout, ms | 9.88 | 20.07 |
| Mean metadata / posting / visibility SQL, ms | 3.50 / 1.85 / 1.95 | 5.73 / 4.20 / 3.98 |
| Mean dispatch / socket emit, ms | 0.20 / 0.10 | 0.70 / 0.10 |
| Sampled arrivals / completed transactions | 536 / 26,848 | 534 / 16,083 |
| Approx. data queries per arrival | 150 | 90 |

P coalesced 117,227 queued updates. Repeated session transactions dominated worker capacity even with substantial coalescing. Acquiring a connection took a small fraction of the queue delay. The correction keeps the five-connection pool, four workers, urgent priority and ordinary FIFO opportunities. Each ordinary worker can take up to 16 queued session keys in the same room. Each key stays serial. The three data statements and BEGIN/COMMIT now serve the batch under one repeatable-read snapshot. There is no permission cache. The input ordinal binds each session to its own account, room, owner, membership boundary, bilateral block digest, mute and visible sequence. Invalid rows keep null slots. Session and room deadlines are checked again before use. Existing admission, revision, health, membership and view fences still run per result. Urgent admission and invalidation work retains its own checks.

### CHAT-R74 coverage and interpretation

`sampled` keeps the original next two recipients, or one for a pair. `extended` rotates 3–10 witnesses, capped at the other eligible peers in the room. Both rotate from the sender. The two wider modes validate current session and room grants before traffic and require coverage of every enrolled peer. Unexpected denial fails this fully eligible fixture. `all` also checks each non-sender's policy for the exact committed ID, including blocks, moderation and historical visibility. It serialises two sends per room with at most eight concurrent reconciliation workers. The extended workload uses up to three per outstanding send alongside the existing global launch cap. No new sockets or rate-limit exemptions.

A matching room/subscription wake can cover multiple pending operations. A wake never confirms a message. An authenticated response must contain exactly one matching ID in the correct room with the expected display name, non-own and available. The ledger checks the persisted sender identity, room, client and server IDs, uniqueness and page order by database sequence. Boundary reads and HTTP 429 retries share a four-attempt limit. An observation taking at least one second counts as delayed. The report separates missing wakes, missing confirmations, duplicate views, deadlines, skipped work, intentional rate limits and unexpected failures. A missing wake still triggers a recovery read and fails qualification. Histograms describe completed operations. Check validity and denominators before interpreting them. Every layout additionally checks offline recovery and read convergence, with a final idempotent submission control.

| All participants | D exact / expected | P exact / expected | Distinct D / P | D / P delayed | D / P p95 ms including worker wait |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10 | 10/10 | 18/18 | 10/10 | 0/0 | 173/246 |
| 50 | 90/90 | 98/98 | 50/50 | 0/0 | 297/748 |
| 100 | 190/190 | 198/198 | 100/100 | 0/37 | 348/1178 |
| 250 | 490/490 | 498/498 | 250/250 | 13/385 | 873/3421 |

All 1,592 expected checks passed on 48 committed messages. Zero missing or duplicate observations. These are complete checks for the connected, authorised cohort on those messages. They do not establish browser paint or sustained all-recipient throughput. The worker queue accounts for some of the latency in this separate correctness scenario.

### Standard profile results

Each layout ran half the standard steady window. Smoke ran for 30 seconds at 1/s, moderate 180 seconds at 4/s and each growth trial 180 seconds at 6/s. All offered sends were attempted. Columns are milliseconds at p95 unless indicated. The generic wake can be unrelated to the exact ID. Small smoke tails are descriptive only.

| Run | Offered/committed | Seen/expected | Send | Wake | Reconcile | Visible | Visible p99 | Read | All 429 | Delayed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| smoke D | 15/15 | 15/15 | 103 | 153 | 72 | 241 | 241 | 84 | 0 | 0 |
| smoke P | 15/15 | 30/30 | 56 | 106 | 56 | 178 | 179 | 74 | 0 | 0 |
| moderate D | 360/360 | 720/720 | 68 | 128 | 76 | 213 | 238 | 110 | 0 | 0 |
| moderate P | 360/360 | 720/720 | 71 | 176 | 73 | 250 | 297 | 112 | 0 | 0 |
| growth-01 D | 540/540 | 1080/1080 | 92 | 175 | 91 | 257 | 486 | 152 | 5 | 0 |
| growth-01 P | 540/539 | 1078/1078 | 111 | 462 | 139 | 569 | 721 | 131 | 7 | 0 |
| growth-02 D | 540/540 | 1080/1080 | 78 | 151 | 82 | 238 | 291 | 125 | 5 | 0 |
| growth-02 P | 540/539 | 1078/1078 | 91 | 419 | 129 | 536 | 742 | 124 | 7 | 2 |
| growth-03 D | 540/540 | 1080/1080 | 77 | 153 | 82 | 238 | 291 | 110 | 5 | 0 |
| growth-03 P | 540/539 | 1078/1078 | 108 | 477 | 157 | 601 | 790 | 185 | 7 | 0 |

Every standard run passed. Growth saw five D and six P pin limits plus one P send limit per trial. No unexpected failures, timeouts, skipped operations, missing confirmations, duplicate persistence, incorrect rooms or observed permission failures. The three trials confirmed 6,474/6,474 recipient observations. Two individual observations exceeded one second. All three p95s were below the target.

| Metric | Reviewed | Revised median or single run | Range across growth | Change |
| --- | ---: | ---: | ---: | ---: |
| 100 D visibility p95 ms | 187 | 213 | single | +13.9% |
| 100 P visibility p95 ms | 342 | 250 | single | −26.9% |
| 250 D visibility p95 ms | 252 | 238 | 238–257 | −5.6% |
| 250 P visibility p95 ms | 1070 | 569 | 536–601 | −46.8% |
| 250 P visibility p99 ms | — | 742 | 721–790 | — |
| 250 P submission p95 ms | 129 | 108 | 91–111 | −16.3% |
| 250 P generic wake p95 ms | 963 | 462 | 419–477 | −52.0% |
| 250 P reconciliation p95 ms | 164 | 139 | 129–157 | −15.2% |
| 250 P read p95 ms | 122 | 131 | 124–185 | +7.4% |
| 250 P mean checkout ms | 0.60 diagnostic | 2.01 | 1.94–2.18 | diagnostic only |
| 250 web peak RSS MiB | ~423 | 531.5 | 445–534.4 | ~+25.7% |
| 250 realtime peak RSS MiB | ~370 | 344.6 | 325.7–351.5 | ~−6.9% |

### Cost and queues

| P run | Arrivals | Session evaluations | Transactions | Data statements/arrival | Coalesced | Mean queue / checkout / transaction ms | Peak waiting / pending | Peak DB sessions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 01 | 534 | 60293 | 3773 | 21.2 | 72996 | 281.15 / 2.01 / 80.06 | 3 / 250 | 18 |
| 02 | 534 | 63828 | 3986 | 22.4 | 69470 | 263.33 / 2.18 / 74.97 | 2 / 250 | 18 |
| 03 | 538 | 61121 | 3835 | 21.4 | 73308 | 280.78 / 1.94 / 79.43 | 2 / 250 | 18 |

Interval alignment and background renewals make per-arrival data query counts approximate. For example run 02 sampled 3,989 metadata, 3,989 posting and 3,987 visibility statements plus transaction control. Mean SQL stages were 20.98, 16.43 and 15.33 ms. Mean dispatch and emission were 0.67 and 0.08 ms. Run 01 measured p95 89 ms on 12 separate contended repository commits. The bottleneck moved from per-session queueing toward larger SQL operations. Pool waits increased slightly, with 0 sampled waiting on the controller. At most four workers served 250 live subscriptions. The peak queue emptied after disconnect in every run. Keep measuring queue age and tail latency.

| Growth | Web / realtime / controller peak RSS MiB | Peak CPU % of one core, same order | Peak PostgreSQL CPU % / MiB | Final web / realtime RSS MiB |
| --- | --- | --- | --- | --- |
| 01 | 534.4 / 344.6 / 440.5 | 84.1 / 138.3 / 362.4 | 132.4 / 489.1 | 508 / 343 |
| 02 | 531.5 / 351.5 / 432.6 | 80.3 / 122.1 / 366.2 | 125.5 / 476.5 | 511 / 349 |
| 03 | 445.0 / 325.7 / 380.1 | 84.1 / 122.1 / 360.4 | 127.9 / 489.7 | 323 / 324 |

Peaks include startup and fixture generation. Web peak RSS exceeded the reviewed figure. The instrumented baseline already reached 530.5 MiB web and 382.1 MiB realtime. These results do not isolate a web memory increase caused by batching. Realtime CPU increased from 108.4% in the diagnostic run while completing more session evaluations. Whole-run maximum sampled realtime event-loop p99 rose from 88.1 to 144.8–172.9 ms. The controller reached 199.5–238 ms. These costs merit staging measurements even with the improvement in delivery.

### Extended witness capacity

At 250 users the ten-witness profile submits up to five times as many authoritative reads per message as standard sampling. Two full-rate attempts **failed** and are excluded from qualified totals.

1. Consecutive witnesses overlapped the next senders. D confirmed 5,400/5,400. P attempted 536 of 540 offered sends and confirmed 4,655/4,780 on 478 commits. The client reported 199 capacity failures including 125 missed reads, one send was rate-limited and two work items were skipped. This is incomplete evidence. All 478 persisted IDs matched.
2. The revised extended selector spaces recipients around the eligible ring and rotates with the sender. The four-request client cap stayed in force. At 6/s D confirmed 5,400/5,400 with 1,011 ms p95. P reached the 25-outstanding-work guard after 86 sends, with six skipped items and 860/860 confirmations. Visibility p95 reached 3,718 ms, submission 1,177 ms and reconciliation 1,008 ms. This is saturation under the larger workload, even without client-cap errors. Investigate HTTP reconciliation CPU, response sizes and database waiting before trying more throughput.

A separately labelled 3/s run kept 250 users and 180 seconds. It confirmed 2,700/2,700 exact observations on 270 D messages and 2,700/2,700 on 270 P messages. All 250 peers were checked in each layout. D/P visibility p95 was 393/818 ms, p99 486/1,187 ms, with 0/58 delayed, no limits, skips or errors. Use it for ten-witness correctness. The comparable 6/s two-witness trials remain the latency gate.

### Soak and resource recovery

The 50-session, 900-second soak completed 900 commits and 1,800/1,800 exact confirmations. Successive D/P visibility p95 pairs were 204/191, 187/195, 190/192, 184/211 and 185/210 ms. Ten reconnect-and-recovery checks had p95 111 ms. Peak web/realtime RSS was 292.4/229.6 MiB, compared with 290.7/228.0 in phase five. Final RSS was 289/229, heap used 104/55 MiB. The last sample had no connections, subscriptions, active room workers or pending work. This suggests a plateau at 50. Longer tests at 250 remain necessary to bound sustained resource use there.

### CHAT-R73 browser measurements

Chromium 157 ran against the production web bundle. Desktop was 1440×1000 and mobile 390×844. Constrained uses the mobile viewport with CDP CPU throttling rate 2 and no network emulation. The same host ran the test driver. Before the foreground window, sign in, open the directory and seeded room, clear the unread boundary, explicitly activate Jump to latest and position the history region. A separate account persists one message every 2.5 seconds using the repository. This exercises realtime and reconciliation at 24 messages/minute, within existing multi-tab budgets. High-rate interactive rendering remains unqualified.

The document clock starts just before driver submission. Socket change receipt is only a wake. Fetch interception and Resource Timing observe request and response end. A test-only React hook records the first commit callback containing the expected article. Controller processing is included between response and commit. MutationObserver detects that exact server ID. The harness verifies exactly one other-author row and the fictional body. Two consecutive animation frames require a foreground document and a centre hit inside the message. This is a viewport rendering opportunity. Chromium does not confirm physical paint. Driver wall duration, persistence, authentication and full-document navigation use separate monotonic intervals. Driver includes Playwright round trips and assertions. No comparisons subtract timestamps from different processes.

A five-message pre-change pilot created 27,530 date formatters during live delivery. The history loop constructed full, short and day formatters repeatedly per row. It now reuses three formatters per render with the current time zone, computes day keys once and preserves row identity, markup, clock semantics and all action handlers. The pilot's response-to-DOM median was 82 ms. The new desktop median was 37 ms with a different initial window. Other components and repeated renders still construct formatters. There is no new content cache or change to authority, read pacing, focus or scroll code.

| Journey | n | Min ms | Median | p95 | p99 | Max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| desktop visible | 100 | 274 | 316 | 404 | 426 | 647 |
| desktop switch | 30 | 840 | 961 | 3430 | — | 14846 |
| desktop switchViewport | 30 | 862 | 981 | 3451 | — | 14866 |
| desktop returnViewport | 30 | 581 | 686 | 968 | — | 3062 |
| desktop older | 30 | 294 | 355 | 412 | — | 446 |
| desktop resume | 6 | 754 | 778 | — | — | 845 |
| mobile visible | 100 | 276 | 316 | 430 | 437 | 438 |
| mobile switch | 30 | 817 | 920 | 1383 | — | 11740 |
| mobile switchViewport | 30 | 841 | 938 | 1400 | — | 11759 |
| mobile returnViewport | 30 | 543 | 669 | 770 | — | 1053 |
| mobile older | 30 | 299 | 380 | 437 | — | 445 |
| mobile resume | 6 | 769 | 791 | — | — | 797 |
| constrained visible | 100 | 416 | 512 | 624 | 1515 | 1987 |

The two original recipient observations were 1,432 and 1,258 ms including automation. Current visible p95s meet the one-second objective. Different timing boundaries and the original sample size preclude a reliable percentage comparison. Older page checks require the preceding ID, retaining the prior boundary exactly once. Earlier observations were 508 and 854 ms. Both revised older p95s met 750 ms. Resume uses an actual second tab and waits for content concealment, then history and live status on return.

| Live stage, p95 ms (n) | Desktop | Mobile | Constrained |
| --- | ---: | ---: | ---: |
| persistence | 41.93 (100) | 56.43 (100) | 44.26 (100) |
| hint | 101.5 (100) | 113 (100) | 106.2 (100) |
| pacing | 102.6 (100) | 102.3 (100) | 105.8 (100) |
| authoritative | 64 (100) | 73.1 (100) | 71.3 (100) |
| responseToCommit | 51.6 (100) | 56.2 (100) | 144.3 (100) |
| responseToDom | 54.4 (100) | 58.5 (100) | 149.3 (100) |
| layout | 1.6 (100) | 1.8 (100) | 4.4 (100) |
| frameInterval | 100.2 (100) | 108 (100) | 214.7 (100) |
| driver | 626.73 (100) | 662.04 (100) | 1501.07 (100) |

| Single observations, ms | Authentication | Directory | First row DOM | First room viewport | Send | Reply | Search | Historical result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| desktop | 1358 | 484 | 995 | 1014 | 330 | 319 | 146 | 140 |
| mobile | 1430 | 447 | 1677 | 1700 | 336 | 344 | 160 | 176 |
| constrained | 1527 | 600 | 1730 | 1763 | — | — | — | — |

Initial observations were previously 1,107 and 1,124 ms. The mobile and constrained initial viewport checks exceeded 1,500 ms. There is no reliable cold-start p95. Search opens the oldest seeded result. The attachment thumbnail and image preview checks run separately under attachment assurance.

**Missed objective.** Warm switching uses full document navigation in an authenticated session. The timer includes load, the expected message and connected status. The viewport column additionally requires an on-screen message. Original switch samples were 758 and 1,109 ms. No improvement is established on this path. Desktop/mobile document response duration p95 was 80/64 ms, followed by 3,377/1,339 ms p95 through readiness. Maxima above 11 seconds are included. The dominant interval covers hydration, protected data fetches, realtime admission and driver waits. Profile these individually with a browser trace before changing navigation or request ownership. Repeated return to the original room was faster. Do not infer warm-switch performance from live delivery.

Live desktop/mobile/constrained windows had 374/377/400 chat fetches, 192/236/793 long tasks totalling 13.8/16.7/99.7 s, zero 429s and zero failures, timeouts or duplicates in the completed runs. Navigation samples every five cycles showed 2,132 DOM elements at each equivalent checkpoint. Sampled heap varied between 43–150 MiB desktop and 60–267 MiB mobile and decreased between some cycles. No forced GC, so long-term retention remains unverified. Each normal profile registered 61 server subscriptions for 61 room documents, one live at the end and zero after teardown. The constrained run registered one.

Earlier attempts are excluded from the completed cohorts. Small pilots exposed a fully loaded history and restoration of the first unread position. In the first full desktop attempt 75 incoming messages were confirmed, then the historical reader correctly held its 200-message window. Observation 76 timed out. The next completed all 100 live checks (442 ms p95) but fast document reloads reached the 30/min ticket budget and one connected-status wait timed out. Navigation now offers 12 two-room cycles per minute outside measured actions. A constrained start failed before traffic when Socket.IO subscribed during its initial polling transport. Server diagnostics recorded the subscription. The harness now checks server admissions across both transports. The earlier successful desktop and mobile counts were independently checked in their server shutdown logs.

### Reproduction and provenance

Follow the disposable database, private credentials and external integration exclusions at the start of this document. Use fresh, free loopback ports. The browser fixture also needs `CHAT_TEST_DATABASE_URL` for the separate disposable chat test database and a local Chromium executable in `CHAT_TUTOR_BROWSER_EXECUTABLE`. The browser web and realtime hostnames must differ for cookie isolation. Use the same web and realtime URLs before the build and at runtime. The group generator connects directly to loopback. Stop on failed runs and inspect the private report before increasing load.

```powershell
$env:CHAT_LIVE_BROWSER_WEB_URL = 'http://127.0.0.1:64532'
$env:CHAT_TUTOR_BROWSER_WEB_URL = $env:CHAT_LIVE_BROWSER_WEB_URL
$env:CHAT_LIVE_BROWSER_REALTIME_URL = 'http://localhost:64533'
$env:NEXT_PUBLIC_REALTIME_URL = $env:CHAT_LIVE_BROWSER_REALTIME_URL
$ports = @('--url','http://127.0.0.1:64532','--realtime-url','http://127.0.0.1:64533')
$growth = @('--high-load','--max-users','250')
$run = 'qualification/031a-' + [guid]::NewGuid().ToString('N')
npm run build
npm run realtime:build
npm run chat:perf:qualification -- --level smoke @ports --output "$run-smoke"
npm run chat:perf:qualification -- --level moderate @ports --output "$run-moderate"
foreach ($i in 1..3) {
  npm run chat:perf:qualification -- --level growth @growth @ports --output "$run-growth-$i"
  if ($LASTEXITCODE) { throw 'Review growth report' }
}
foreach ($level in 'smoke','baseline','moderate') {
  npm run chat:perf:qualification -- --level $level @ports --recipient-mode all --output "$run-all-$level"
  if ($LASTEXITCODE) { throw 'Review correctness report' }
}
npm run chat:perf:qualification -- --level growth @growth @ports --recipient-mode all --output "$run-all-250"
npm run chat:perf:qualification -- --level growth @growth @ports --recipient-mode extended --recipient-sample-size 10 --messages-per-second 3 --output "$run-extended"
npm run chat:perf:qualification -- --level soak @ports --output "$run-soak"
$env:CHAT_PERF_PILOT = '0'
foreach ($profile in 'desktop','mobile','constrained') {
  $env:CHAT_PERF_VIEWPORT = $profile
  npm run chat:perf:browser
  if ($LASTEXITCODE) { throw 'Review browser report' }
}
```

Omitting `--messages-per-second 3` from the extended command reproduces the 6/s stress condition. Use a fresh output and expect possible saturation. Browser reports use unique timestamped paths under `dist/performance/qualification`. Keep raw logs private. Run `npm run chat:test:assurance` separately because it rebuilds the application.

All local measurements used the reviewed Git HEAD plus working tree changes. Runtime manifests include source and Git state, so changes to tests, counters and the harness change the hash. No claim of a clean build from the later commit. The original instrumented build was `WIo4pzpSwCNhqokIS0XSG`. The revised Next build was `KFmmH-S3WMr2b9sYTNUHx`. Remaining changes after the last measurement were tests and documentation.

| Measurement | Combined runtime/source SHA-256 |
| --- | --- |
| Instrumented baseline | `7551448e86d149d889f8541d4ff170f761d1b5cae941b8f76d008a32bfcb274a` |
| Smoke, all 10 | `30d0def79112514245a1e91068c7b834401d14cfe143cfcb81d2963ebac9dfed` |
| Moderate, three growth, all 50–250, initial extended | `f30fa9e5dadd9a8d049f08765697bf0d08b150b561d64bde6143a6d05cf84439` |
| Spaced extended and soak | `66a668a5464dd7ae8355aa2c726fad16abbff5d989aa1f96507e510e0ef0f061` |
| Desktop and mobile | `863d018ead32cd9b2d376a15f95bdf5911b2193077232a9394ff6d9f917c0e36` |
| Constrained with server admission counter | `bef9ff8d2bbf53afebc2d556e6048082d8e7ee25c6b67449533d54b37deeb184` |

### Validation and capacity recommendation

The eleven successful qualification runs verified 16,751/16,751 observations on 5,475 committed messages, with no confirmed loss or duplicate persistence. Excludes diagnostics, failed attempts, browser samples and setup controls. All reported owned-schema removal and runtime verification. The dedicated PostGIS container and volume were removed after checking both databases for remaining test schemas and clients. The separate assurance Compose project was also removed.

| Local check | Result |
| --- | --- |
| `npm run lint`, `chat:typecheck`, `realtime:typecheck`, `realtime:client:typecheck`, `messaging:typecheck`, `deploy:typecheck`, `perf:typecheck` | Passed using npm scripts |
| `npm run perf:test` | 163 passed |
| `npm test` | 3,603 passed, none skipped. Two additional test-only checks were subsequently included in the focused 78-test pass for permission projection and history rendering |
| `npm run build`, `npm run realtime:build` | Passed, also rebuilt under assurance |
| `node --import tsx --test --test-concurrency=1 tests/integration/realtime-room-*.test.ts` | 33 passed, including mixed sessions and both block directions |
| `npm run chat:test:safeguarding` and `npm run chat:test:safeguarding-alerts` | One each passed |
| `npm run chat:test:live` and `npm run chat:test:replies:browser` | 12 and 25 passed, including draft recovery, protected quotes, access changes and keyboard focus |
| `npm run chat:test:assurance` | 4 assurance, 4 storage, 2 monitoring, 1 browser passed. Five thumbnail samples ranged 63–80 ms, mobile preview 172 ms once. The separate single automation-inclusive recipient observation after older history was 1,381 ms |
| `git diff --check` | Passed |

**CHAT-R72 RESOLVED** for the comparable local profile. **CHAT-R73 PARTIALLY RESOLVED** due to warm switching, limited cold-start samples and unproven long-term browser retention. **CHAT-R74 RESOLVED** for configurable correctness coverage, with ten-recipient 6/s throughput resource limited. CI is a separate gate.

The highest repeatably qualified local load is 250 connected sessions at 6/s with standard witnesses. For Railway, retain the existing single realtime instance and five-connection pool. Start staging at 50 then 100 and gate 250 on same-region database latency, session churn, real browser reconciliation fan-out and stable heap over longer soaks. Trial at least two vCPUs with 1 GiB each for web and realtime and retain the four-CPU/3 GiB database test envelope as a starting estimate. Budget for peaks above 530 MiB web plus native memory, database maintenance and separate attachment workers. Track queue age, connection waits and CPU before resizing. Keep production rollout and 500+ users on hold. Neither local sampling nor a successful CI run demonstrates that 250 active browsers can each fetch every change at 6/s.

## TS-CHAT-031B — Room Navigation and Browser Readiness

### CHAT-R73 investigation

The reviewed source was `214dfbc5018bf163c21e1d1ed520e708d3cced58`. The original `switch` timer starts in Node before `f.openChat`. It includes bringing the tab forward, a full document load, the fixture's authenticated navigation check (30 ms polling and bounded session-429 recovery), history, connected status and a parallel expected-article wait. `switchViewport` then hit-tests the centre of **any** history article. It can overstate time to readable content and cannot prove the intended row was on screen. The original directory anchors also loaded a full document. A hard reload discards the provider and requires fresh session, ticket, uncached post-ticket session verification, transport and subscription work. The independent HTTP path can finish much earlier.

Instrumented pre-change diagnostic runs used five live sends and 30 direct switch/return pairs per profile. Typical stage rows use the middle trace by driver duration, alongside the original cohort median. The following times are cumulative milliseconds in Chromium, except the original driver column. No account IDs, credentials, message bodies or full network captures are published.

| Direct switch | Document end | Init script | Session headers | Ticket headers | History end | Target commit | Target viewport | Socket | Room ACK | Connected UI | Original driver |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Desktop typical | 67 | 422 | 475 | 517 | 639 | 651 | 667 | 590 | 666 | 812 | 893 |
| Mobile typical | 68 | 466 | 532 | 586 | 662 | 676 | 698 | 615 | 687 | 844 | 853 |
| Desktop slowest | 63 | 439 | 499 | 560 | 665 | 676 | 690 | 11813 | 11863 | 12011 | 12287 |
| Mobile slowest | 65 | 459 | 514 | 563 | 631 | 644 | 657 | 12723 | 12771 | 12922 | 13338 |

Desktop initial session verification succeeded. The follow-up session GET returned HTTP 429 at about 591, 1179, 2873 and 5288 ms. Mobile recorded the same sequence at 572, 1353, 2947 and 5843 ms. The old retry loop obtained five successful tickets before the socket connected. Better Auth uses the database limiter, with a default 100 requests and a ten-second quiet interval from the last accepted request. Rapid reloads and focus changes can exhaust it even within the separate ticket budget. In both traces about 94% of time to connected UI elapsed between the first ticket headers and socket establishment. The observed delay preceded subscription processing. It was reproducible independently of Playwright's status wait. This explains the reproduced tail and is consistent with 031A's 11–15 second delays. Individual historical requests cannot be reconstructed from 031A aggregates.

### Application and ownership

- Directory card and detail **Open chat** links now use the installed Next.js router with prefetch off. The route carries a shell with no protected message history. The existing authenticated provider may be connected or still connecting. The room still needs a current HTTP projection and separately authorised subscription. The implementation adds no navigation control, protected cache, polling or migration. Existing rate limits apply.
- **Back to Chat Rooms** still obtains a new server projection. The directory contains protected server-rendered membership information. A hidden Next Activity retires directory authority and forces a fresh request on restoration. Hiding a chat resets the visit tree and its controller, draft and subscription. This preserves the existing policy for leaving the page. Drafts survive in-place recovery under the existing rules.
- Post-ticket session throttling now honours Retry-After or X-Retry-After through the existing bounded identity-specific cooldown. The session must pass again before a replacement ticket and after issuance. This limits wasted work but cannot cut a mandatory ten-second wait to one second. The 30-pair desktop diagnostic after the change had one 429, two tickets, viewport at 682 ms, connected UI at 10,942 ms and the original driver at 11,238 ms.
- No server realtime, admission, membership, moderation, attachment, read-boundary or eligibility policy changed. Existing generation, identity and socket ownership checks reject delayed callbacks. Occupancy remains tied to the current subscription. A successful HTTP read alone never produces a connected status.

### Measurement contract

The existing driver timers and load generator are retained. New observations are from an init script in disposable Chromium only. `performance.timeOrigin + performance.now()` correlates browser documents. Direct timings begin just before commanding navigation. Actual user timings begin in capture phase on the visible link's activation. The directory leg and the entire two-action journey are measured separately in Node. Browser and driver percentiles are computed independently, without subtracting clocks across processes.

- Record document and route response, script availability, first React root commit, session and ticket requests, unread and reconciliation calls, commit containing the expected message, DOM observation and first hit test. The route must match the exact room and the article must match its fictional message ID. Viewport requires foreground, nonzero size, centre-height hit testing and stable top across two animation frames. This approximates scroll settling and a paint opportunity. It cannot prove physical display or rule out later movement. The cold unread window may intentionally show an earlier message.
- Composer readiness observes the enabled writable textarea. Transport and Socket.IO connection, outgoing room request, matching subscription ID and successful ACK are separate. Polling and WebSocket listeners can observe adjacent callbacks in different order. A reused socket can predate the measured click. Complete readiness is the latest of target viewport, composer, ACK and connected UI. Long tasks, root commits, heap, DOM and service counters are diagnostic samples. First commit approximates hydration or transition. Admission, metadata and history share an authorised response. Controller publication is bounded by response and commit where observable. No internal production marks are installed.
- Resource timing, fetch and Playwright response observations overlap. Response listeners survive document reloads. Counts are scoped to the observed windows, so a request can start in the directory and complete after the click. Two unread or reconcile requests can serve initial authority and subsequent subscription convergence. Report subscription retries and document retries separately. No successful slow operation is trimmed. A failed navigation preserves its trace and stops the run. Safety exercises and pilots are separate from the steady cohorts.

### Production Chromium results

Chromium 157.0.8103.79, desktop 1440 × 1000 and mobile 390 × 844. C1 applies CDP 2× CPU throttling to mobile. Each D/M run includes one cold open, 100 live messages, 50 direct B and 50 direct A returns with older history, 50 directory B and 50 directory A returns. C1 has 30 of each navigation and history case. Twelve pairs per minute and 24 live sends per minute preserve 031A's offered pace. All five runs completed. The last two travel columns include **Back to Chat Rooms**, waiting for the target link, clicking it and waiting for browser readiness. They exclude human decision time.

| Run, p95 ms | Direct B original | Direct A original | Open B viewport | Open B complete | Open A viewport | Open A complete | Travel B | Travel A | Live | Older |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D1 | 1531 | 819 | 315 | 434 | 524 | 681 | 1196 | 1312 | 430 | 483 |
| D2 | 1177 | 701 | 417 | 547 | 490 | 629 | 1478 | 1292 | 383 | 375 |
| M1 | 1536 | 832 | 428 | 561 | 520 | 650 | 1288 | 1284 | 443 | 528 |
| M2 | 1301 | 932 | 429 | 533 | 573 | 765 | 1320 | 1495 | 544 | 714 |
| C1 | 2375 | 1281 | 484 | 1361 | 570 | 960 | 2330 | 1517 | 568 | 935 |
| Desktop pooled | 1504 | 798 | 320 | 518 | 510 | 653 | 1399 | 1295 | 425 | 426 |
| Mobile pooled | 1411 | 926 | 428 | 535 | 560 | 728 | 1301 | 1354 | 503 | 613 |

Pooled values use raw observations and nearest rank. Below, values are **minimum / median / p95 / p99 / maximum** in ms. Omit p99 below 100 observations. Pooled desktop and mobile each have 100 samples per row, 200 for live. Constrained has 30 and 100 respectively.

| Operation | Desktop | Mobile | Constrained |
| --- | --- | --- | --- |
| Direct switch | 794 / 931 / 1504 / 11285 / 11342 | 795 / 948 / 1411 / 7565 / 11353 | 1740 / 1844 / 2375 / – / 12181 |
| Direct return | 515 / 626 / 798 / 941 / 1350 | 522 / 679 / 926 / 10831 / 10899 | 1150 / 1199 / 1281 / – / 1308 |
| Open viewport | 148 / 218 / 320 / 454 / 673 | 162 / 194 / 428 / 456 / 613 | 266 / 297 / 484 / – / 1235 |
| Open complete | 256 / 316 / 518 / 10264 / 10284 | 239 / 295 / 535 / 694 / 10249 | 380 / 410 / 1361 / – / 10275 |
| Return viewport | 199 / 260 / 510 / 530 / 546 | 227 / 480 / 560 / 601 / 605 | 444 / 527 / 570 / – / 578 |
| Return complete | 347 / 404 / 653 / 695 / 701 | 341 / 608 / 728 / 781 / 10197 | 825 / 871 / 960 / – / 1428 |
| Both actions to B | 631 / 717 / 1399 / 10637 / 10650 | 635 / 712 / 1301 / 7544 / 10636 | 1268 / 1337 / 2330 / – / 11116 |
| Both actions to A | 602 / 811 / 1295 / 1357 / 1378 | 585 / 1250 / 1354 / 10641 / 10904 | 1359 / 1407 / 1517 / – / 1996 |
| Live recipient | 271 / 316 / 425 / 593 / 1037 | 274 / 319 / 503 / 791 / 1008 | 402 / 489 / 568 / 1544 / 1990 |
| Older history | 277 / 355 / 426 / 631 / 652 | 316 / 386 / 613 / 803 / 956 | 713 / 774 / 935 / – / 957 |

#### Comparison with the reviewed qualification

The historical switch included live readiness. The exact-row and directory columns are new measures. No percentage improvement is inferred between different operations.

| Metric in ms, p95 unless stated | Desktop 031A | Desktop 031B | Mobile 031A | Mobile 031B |
| --- | --- | --- | --- | --- |
| Warm direct switch, original | 3430 | 1504 | 1383 | 1411 |
| Direct viewport after connected wait, original | 3451 | 1523 | 1400 | 1433 |
| Previous room, original | 968 | 798 | 770 | 926 |
| Live visibility | 404 | 425 | 430 | 503 |
| Older history | 412 | 426 | 437 | 613 |
| Maximum original switch | 14846 | 11342 | 11740 | 11353 |
| Initial authorised content, direct | — | 959 | — | 1114 |
| Connected status, direct | — | 1252 | — | 1269 |
| Subscription ACK, direct | — | 1102 | — | 1044 |
| Actual Open chat, exact row | — | 320 | — | 428 |

031A constrained live p95 was 624 ms with no comparable navigation cohort. Five cold starts cannot establish a reliable cold p95.

| Browser stage p95 ms | Desktop direct | Desktop Open | Mobile direct | Mobile Open | C1 direct | C1 Open |
| --- | --- | --- | --- | --- | --- | --- |
| Unread headers | 878 | 244 | 986 | 364 | 1612 | 387 |
| First reconciliation end | 938 | 289 | 1082 | 406 | 1672 | 427 |
| Target commit | 952 | 303 | 1105 | 416 | 1809 | 451 |
| First authorised row hit | 959 | 313 | 1114 | 426 | 1833 | 469 |
| Stable viewport | 966 | 320 | 1123 | 428 | 1872 | 484 |
| Composer | 956 | 310 | 1110 | 420 | 1824 | 463 |
| Subscription ACK | 1102 | 370 | 1044 | 384 | 1938 | 1090 |
| Connected UI | 1252 | 518 | 1269 | 535 | 2266 | 1361 |
| Node through assertions | 1531 | 899 | 1446 | 943 | 2417 | 1514 |

Document end p95 was 86/104/80 ms and route headers 69/40/25 ms (desktop/mobile/C1). Direct socket establishment p95 was 1049/985/1850 ms. An Open chat measurement often overlaps a directory connection already in progress. Summing percentiles would double count parallel work.

#### Tails, resources and correctness

All 925 timed opens across the five final runs completed. Each had one room subscription and one socket at inspection. Each directory click issued one route fetch. The server received one subscription per opening. The 500 live observations saw no duplicate expected rows or unconfirmed delivery. Timed opens recorded zero timeouts, failed operations, subscription retries, 503s, failed fetches or aborts in the observed windows. These counts exclude deliberate fault injection. The five cold driver samples were 1470, 1031, 1056, 988 and 1698 ms in D1/D2/M1/M2/C1 order.

All 14 openings over five seconds are accounted for below. Numbers are driver through assertions / target viewport / ACK in ms. Every affected connection eventually showed connected UI. No ticket endpoint rejection, sustained socket timeout or unrelated room wait was needed to explain them.

| Run | Direct, post-ticket 429 with 10 s cooldown | Direct, initial session 429 and bounded fixture reload | Open chat, directory session cooldown |
| --- | --- | --- | --- |
| D1 | 11371 / 749 / 10760 | 7504 / 7035 / 6950 | 10323 / 221 / 10120 |
| D2 | 11312 / 715 / 10738 | 7106 / 6812 / 6811 | 10316 / 217 / 10101 |
| M1 | 11380 / 771 / 10788 | 7614 / 6879 / 6865 | 10287 / 190 / 10105 |
| M2 | — | returns 10890 / 10658 / 10505 and 10938 / 10709 / 10538 | return 10264 / 251 / 9994 |
| C1 | 12227 / 1521 / 11638 | — | 10349 / 484 / 10098 |

Thirteen opening windows saw a session 429. The M2 return inherited the ten-second wait from a 429 received 266 ms into the preceding directory visit. Four additional directory legs exceeded five seconds. D1/D2/M1 took 6666/6704/6645 ms after a six-second Retry-After, M2 took 10472 ms after ten seconds. All four recovered via **Check access again**. The first three direct reloads above had six-second deadlines, M2's two had ten seconds. In the slowest C1 case the document ended at 53 ms, ticket headers arrived at 1347 ms, socket at 11595 ms and live status at 11798 ms. The original driver took 12181 ms. Long waits remain possible even though normal user clicks are faster.

| HTTP calls started in the final document during B opens | Session | Ticket | Unread | Reconcile | Route | Already connected at activation |
| --- | --- | --- | --- | --- | --- | --- |
| Desktop direct / Open | 204 / 4 | 102 / 2 | 202 / 202 | 200 / 200 | 0 / 100 | 0 / 19 |
| Mobile direct / Open | 202 / 2 | 101 / 1 | 201 / 201 | 200 / 200 | 0 / 100 | 0 / 94 |
| C1 direct / Open | 62 / 2 | 31 / 1 | 61 / 61 | 60 / 60 | 0 / 30 | 0 / 29 |

The desktop/mobile/C1 directory legs themselves saw 291/287/60 session responses and 199/198/60 ticket responses before the link was ready. A new document on that leg remains costly. No claim of zero tickets for the entire trip. Peak sampled JS heap across room trace endpoints was 382/476/468 MiB. User return DOM peaks were 850/850/853 elements. These are snapshot values across navigations with Chromium GC. Retained size was not measured. Direct B long task counts were 0/1/2, Open B 0/0/3. Larger A returns generated more work. No accumulating service subscriptions were observed. The measurements do not establish long-term listener or controller retention.

Each run separately exercised browser history and empty draft on re-entry, leaving B during a held reconciliation before opening C, an injected 503 ticket failure with independently authorised HTTP content (389–675 ms) and subsequent live recovery (1738–2083 ms from start), removal on back and a suspended room. A mutation observer checked for transient visible restoration of the removed member's target. The controlled controller tests retire previous visits during success, 429, 503 and network failures and reject old ACKs after sign-out, expiry or account change. These tests run with existing test discovery. The full browser timing profiles remain local.

Development attempts are separate. Two desktop diagnostics (one before and one after the routing change) timed out at the exact-row check on return despite connected status. A row at 904–997 px was not hit-testable. Setup now waits for an actionable unread control when unread status is present before marking read. No scroll override was added to the timed open. The precise layout race was not established. A constrained pilot failed on a missing test-transpiler helper in the removal observer and passed after fixing its injection. These failures are outside the five full passes.

### Reproduction

Use the isolated environment and `$ports` and `$growth` definitions in the 031A reproduction above, with disposable PostGIS, synthetic identities and integrations disabled. Retain separate private output paths. Browser results are timestamped under `dist/performance/qualification/031b-<profile>-*/browser.json`. The raw sample arrays, per-navigation response statuses, counts, stage traces, failures and timeouts accompany the summary. The local production build ID was `0tCvAgwPiNreZyEMOdQqP`. Runtime digest `4b10453cdfb7ae6ed1a1c3937c014d02f5b3cdca0d63381b571b763d9c9f7c9b` identifies the measured workspace for the five full browser runs and group profiles. Final review restored the document-relative Request, Response and AfterResponse fields after the original viewport timer, scoped selectors to the message history and visible room composer, and made the recorded one-socket check an assertion. All three pilots passed again with those checks (digest `70c2b3be664532b26d846fdde3e934458dc26c8310a926c35b3aa1d23092aeac` before the final unit-test type guard). The full cohorts used the same application build, with the earlier probe and the room as the sole writable composer. No full cohorts were rerun for the test-only changes.

```powershell
$run = 'qualification/031b-' + [guid]::NewGuid().ToString('N')
npm run build
npm run realtime:build
$env:CHAT_PERF_PILOT = '1'
$env:CHAT_PERF_VIEWPORT = 'desktop'
npm run chat:perf:browser
# Optional 30-pair diagnostic with five live observations
$env:CHAT_PERF_TRACE = '1'
npm run chat:perf:browser
$env:CHAT_PERF_TRACE = '0'
$env:CHAT_PERF_PILOT = '0'
foreach ($profile in 'desktop','mobile','constrained','desktop','mobile') {
    $env:CHAT_PERF_VIEWPORT = $profile
    npm run chat:perf:browser
    if ($LASTEXITCODE) { throw "Review browser qualification failure" }
}
npm run chat:perf:qualification -- --level smoke @ports --output "$run-smoke"
npm run chat:perf:qualification -- --level moderate @ports --output "$run-moderate"
npm run chat:perf:qualification -- --level growth @growth @ports --output "$run-growth"
npm run chat:perf:qualification -- --level growth @growth @ports --recipient-mode all --output "$run-all"
npm run chat:perf:qualification -- --level soak @ports --output "$run-soak"
```

### Realtime regression checks

The same local production build and isolated PostGIS fixture ran the existing group harness. D/P means distributed/popular. The 250-user all-recipient correctness run sends at its own deliberately bounded rate. It does not measure throughput at six messages per second.

| Scenario | D/P visibility p95 ms | D/P visibility p99 ms | Confirmed / expected | Harness outcome |
| --- | --- | --- | --- | --- |
| Smoke | 342 / 209 | small sample | 45 / 45 | PASS |
| 100 at 4/s | 206 / 251 | 229 / 314 | 1440 / 1440 | PARTIAL |
| 100 at 4/s repeat | 183 / 257 | 189 / 339 | 1440 / 1440 | PASS |
| 250 at 6/s | 216 / 519 | 244 / 616 | 2158 / 2158 | PASS |
| 250 all recipients | 611 / 2515 | 689 / 2590 | 988 / 988 | PASS for correctness |
| 50 for 900 s | 173–196 / 184–234 | — | 1800 / 1800 | PASS |

The first 100-user run missed the separate popular read objective, 216 ms p95 on 33 observations versus 200 ms. Its median was 81 ms with no sampled database lock waits. The repeat produced 145 ms p95. The reason for that variation is unproven. At 250 the limiter rejected 11 pin updates and one submit, leaving 1079 commits. The all-recipient popular phase confirmed 249 peers on each of two sends, with 346 late observations. Correctness held, but full fan-out is expensive. No missing or duplicate views were reported. The sampled, extended and all modes and server algorithms are unchanged. Extended throughput was not requalified. All six runs verified runtime identity and cleanup. Both disposable databases had zero remaining test resources at teardown and the owned container was removed.

### Local validation and decision

| Command or check | Result |
| --- | --- |
| `npm run lint`, `chat:typecheck`, `realtime:typecheck`, `realtime:client:typecheck`, `messaging:typecheck`, `deploy:typecheck` and `perf:typecheck` | Passed. The client check required an explicit assertion for an optional test method |
| `npm test` and `npm run perf:test` | 3616 and 165 passed, zero skips |
| `npm run build` and `npm run realtime:build` | Passed, also rebuilt in assurance |
| `node --import tsx --test --test-concurrency=1 tests/integration/realtime-room-*.test.ts` | 33 passed |
| `npm run chat:test:live` and `npm run chat:test:replies:browser` | 12 and 25 passed |
| `npm run chat:test:safeguarding` and `npm run chat:test:safeguarding-alerts` | One each passed |
| `npm run chat:test:directory` | 23 passed after setting the required `CHAT_DIRECTORY_BROWSER_WEB_URL` to the loopback web URL. First attempt stopped at fixture setup |
| `npm run chat:test:assurance` | 4 assurance, 4 storage, 2 monitoring and 1 browser passed. Compose services removed |
| `git diff --check` | Passed |

**CHAT-R73 PARTIALLY RESOLVED.** Both ordinary Open chat and prior-room return pass the desktop and mobile p95 targets. Direct complete readiness, both actions together and constrained history still miss their respective objectives. No unexplained five-second tail remains in the completed cohorts. Immediate reappearance, duplicate subscriptions and wrong-room results were not observed in the tested scenarios. Longer retention profiling and broader device testing remain open. **CHAT-R72 RESOLVED** for standard sampled load and **CHAT-R74 RESOLVED** for configurable verification. Keep release approval separate from CI and retain the previous staging limits.

## TS-CHAT-031C — Final Navigation Performance and Authentication Optimisation

Reviewed source `348586adc18b9eb871e36d3ec00d7991a0edb3de`. This section follows the previous sections' production Chromium and local PostGIS procedure. All data came from isolated fictional accounts. Results describe this machine and fixture.

### Where the time went

A focused 2× CPU diagnostic on the reviewed application saw the next document finish at 69 ms, the outgoing page enter pagehide at 131 ms and visibilitychange at 639 ms. The new script could start only at 657 ms. Large windows paid this cost when leaving a room with a long history. Multiple lifecycle events could conceal the same visit repeatedly. Each row constructed menu and dialog trees on initial render and subsequent updates, including during concealment.

For older history in that diagnostic the click arrived at 94 ms, reconciliation ran from 95 to 154 ms, the React commit was observed at 427 ms, DOM observation at 562 ms and the driver completed at 818 ms. Temporary local HTTP and pg probes measured median elapsed handler times of 52.8 ms for the room page, 17.6 ms for session, 23.6 ms for ticket, 55.2 ms for reconciliation and 146.9 ms for the directory. The corresponding sums of pool checkout intervals per request had medians 0.2/0.2/0.1/0.1/1.5 ms. Only request classes, durations and counts were recorded. The probes wrapped asynchronous calls in the diagnostic process only. Handler times include rendering, authorisation and I/O. Concurrent SQL times overlap. No independent serialisation or server render time is inferred.

The separate 250-session plan sample used `chat_room_message_roomId_messageSequence_key` for older history (0.061 ms), `chat_room_member_identity_idx` for membership (0.017 ms) and `chat_room_discovery_idx` for directory discovery (1.447 ms). These samples isolate query execution from end-to-end rendering. Existing cursor bounds, page size, message merging, chronological order, scroll anchors, moderation, replies, file cards and reaction logic stay intact.

### Changes and trust boundaries

- The ordinary **Back to Chat Rooms** link now uses a Next.js transition without prefetch. The root provider remains the owner. The directory gets a fresh server render and a new boundary key. Previous Activity state stays cleared on restoration, with the existing full reload gate on a retained boundary. Without IntersectionObserver the return link falls back to ordinary document navigation. Direct URLs still reload.
- The eligible directory request already has a trusted actor. It passes that same request's actor to the workflow read and runs its budget check alongside options and room listing. Other workflow entry points still authenticate independently. Each transaction checks the live session and authority. The final membership/action consistency check can suppress the entire projection. No protected result cache was added.
- Equivalent foreground events within one visit join the outstanding verification. An already concealed departure without new work needs no second concealment. A new check is still invalidated by hiding, explicit invalidation, identity changes or disposal. Root authentication, foreground verification and post-ticket checks own their own abort signals. No cross-visit promise, credential or shared cancellation is introduced.
- An invalid socket streak could send an unrelated failure straight back into verification, including a rate-limited verification itself. Only another invalid socket counts toward that threshold. The existing generation, scope, offline and sign-out fences and bounded retry scheduler remain. Retry-After has precedence over X-Retry-After. Initial session data cannot satisfy fresh post-ticket validation.
- The same Radix menu trigger stays mounted for exact focus return. Its menu portal and report dialog are created only once that row has been invoked. The original row owner retains report state, cancellation and auth invalidation for the full visit.


### Final browser qualification

Production build `Cy0UDhUhSiNmhgLwutRHm` on the reviewed commit plus these application changes. D3 used workspace digest `0bd14548cf1ffbcc73113ba77a75cc9f887ba0e990cdd8bf0a42be4d893b2916`. M5, C2, D4 and M6 used `522169b9be8936fd9eea0bc7105ebe4e4aa08ab69d0bd93e850d67e64038dc75`. The difference is fixture setup instrumentation and waiting for authenticated dashboard and directory transport handoff before the cold open. The runtime stayed fixed. Run labels are local identifiers. Pooled desktop and mobile results combine all raw observations from their respective completed runs using nearest rank. Percent changes use rounded p95 values.

The profiles, room sizes, history, pace, direct full document and click boundaries follow 031B. A is the original room and B the other room. Open starts at activation. Complete still requires the latest of the exact message in the viewport, enabled composer, matching subscription ACK and live UI. Direct includes the original driver wait. Via directory starts before clicking Back and ends after the second click and readiness. A visible Open chat link on a client transition can now appear without an initial browser session response. The harness observes the link and target row on animation frames before the same locator checks, avoiding up to a locator backoff interval. Journey improvements therefore include driver detection time. No equivalent change was made to the original direct timer. History still times click through the preceding row and now checks the entire ordered suffix.

| p95 ms, 031B → 031C | Desktop | Mobile | Constrained |
| --- | --- | --- | --- |
| Direct B | 1504 → 701 (-53.4%) | 1411 → 747 (-47.1%) | 2375 → 1382 (-41.8%) |
| Direct A | 798 → 651 (-18.4%) | 926 → 741 (-20.0%) | 1281 → 1140 (-11.0%) |
| Open B viewport | 320 → 214 (-33.1%) | 428 → 214 (-50.0%) | 484 → 280 (-42.1%) |
| Open B complete | 518 → 319 (-38.4%) | 535 → 314 (-41.3%) | 1361 → 363 (-73.3%) |
| Open A viewport | 510 → 266 (-47.8%) | 560 → 258 (-53.9%) | 570 → 384 (-32.6%) |
| Open A complete | 653 → 346 (-47.0%) | 728 → 384 (-47.3%) | 960 → 548 (-42.9%) |
| Via directory B | 1399 → 701 (-49.9%) | 1301 → 691 (-46.9%) | 2330 → 805 (-65.5%) |
| Via directory A | 1295 → 722 (-44.2%) | 1354 → 748 (-44.8%) | 1517 → 966 (-36.3%) |
| Live | 425 → 317 (-25.4%) | 503 → 339 (-32.6%) | 568 → 549 (-3.3%) |
| Older | 426 → 237 (-44.4%) | 613 → 282 (-54.0%) | 935 → 539 (-42.4%) |

Every pooled standard p95 is below 1,000 ms and history is below 750 ms. Constrained live and history pass those respective gates. Other constrained metrics are descriptive. The constrained full reload still spends substantial time leaving the previous document and mounting the new one. D4 alone missed the directory B objective at 1,084 ms.

Each cell gives **count / minimum / median / p95 / p99 / maximum** in ms. A dash suppresses p99 below 100 observations. D3D4 and M5M6 denote the pooled standard profiles.

| ms | D3 | D4 | M5 | M6 |
| --- | --- | --- | --- | --- |
| Direct B | 50/539/651/712/–/824 | 50/504/650/698/–/730 | 50/534/596/740/–/776 | 50/518/628/757/–/768 |
| Direct A | 50/428/571/855/–/10723 | 50/421/565/631/–/10758 | 50/444/548/731/–/10819 | 50/433/569/763/–/10717 |
| Open B viewport | 50/151/176/197/–/201 | 50/164/180/310/–/463 | 50/157/181/214/–/221 | 50/165/178/218/–/228 |
| Open B complete | 50/263/293/309/–/332 | 50/281/295/538/–/2414 | 50/283/297/313/–/324 | 50/279/297/326/–/328 |
| Open A viewport | 50/190/211/240/–/266 | 50/192/214/302/–/343 | 50/197/228/277/–/343 | 50/198/208/242/–/364 |
| Open A complete | 50/297/314/340/–/346 | 50/290/314/436/–/2430 | 50/297/331/424/–/432 | 50/282/317/365/–/2445 |
| Via directory B | 50/643/653/685/–/728 | 50/642/656/1084/–/5513 | 50/647/663/691/–/702 | 50/645/659/691/–/700 |
| Via directory A | 50/655/674/701/–/717 | 50/646/674/810/–/2797 | 50/666/696/789/–/808 | 50/651/680/739/–/2822 |
| Live | 100/253/279/322/849/1245 | 100/249/263/286/879/1280 | 100/255/274/320/817/1211 | 100/247/281/344/1000/1400 |
| Older | 50/173/190/238/–/266 | 50/167/182/237/–/2536 | 50/179/201/262/–/282 | 50/174/228/295/–/340 |

| ms | D3D4 | M5M6 | C2 |
| --- | --- | --- | --- |
| Direct B | 100/504/651/701/730/824 | 100/518/607/747/768/776 | 30/1029/1184/1382/–/1466 |
| Direct A | 100/421/567/651/10723/10758 | 100/433/556/741/10717/10819 | 30/859/978/1140/–/11247 |
| Open B viewport | 100/151/177/214/442/463 | 100/157/179/214/221/228 | 30/173/205/280/–/312 |
| Open B complete | 100/263/294/319/563/2414 | 100/279/297/314/327/328 | 30/258/302/363/–/376 |
| Open A viewport | 100/190/212/266/342/343 | 100/197/216/258/343/364 | 30/264/283/384/–/392 |
| Open A complete | 100/290/314/346/442/2430 | 100/282/322/384/432/2445 | 30/396/445/548/–/550 |
| Via directory B | 100/642/654/701/2795/5513 | 100/645/660/691/700/702 | 30/666/719/805/–/826 |
| Via directory A | 100/646/674/722/869/2797 | 100/651/689/748/808/2822 | 30/791/839/966/–/1118 |
| Live | 200/249/269/317/879/1280 | 200/247/277/339/1000/1400 | 100/204/386/549/1769/2157 |
| Older | 100/167/185/237/266/2536 | 100/174/209/282/332/340 | 30/388/436/539/–/556 |

### Diagnostic timing boundaries

These additional observations are elapsed offsets within their own clocks. The first root commit approximates hydration, and JS measures observed script availability. The visible message commit follows the authorised response. Directory timing goes through link availability. ACK in the user rows starts at the second click. Older starts at probe arming just before the original driver timer. Overlapping stages cannot be summed.

| Stage, median / p95 ms | Desktop | Mobile | Constrained |
| --- | --- | --- | --- |
| switch.documentRequest | 11/14 | 12/16 | 12/19 |
| switch.responseStart | 14/17 | 15/20 | 15/24 |
| switch.documentEnd | 58/66 | 62/78 | 59/83 |
| switch.hide | 46/56 | 48/63 | 100/146 |
| switch.hidden | 170/204 | 189/237 | 525/618 |
| switch.script | 177/213 | 196/244 | 544/640 |
| switch.js | 175/210 | 194/242 | 538/635 |
| switch.firstCommit | 205/241 | 224/288 | 649/773 |
| switch.sessionHeaders | 233/272 | 254/317 | 654/770 |
| switch.ticketHeaders | 285/332 | 310/403 | 752/879 |
| switch.unreadHeaders | 356/409 | 343/449 | 805/933 |
| switch.reconcileEnd | 397/454 | 387/502 | 869/1027 |
| switch.commit | 407/468 | 397/514 | 901/1082 |
| switch.viewport | 422/487 | 415/536 | 958/1132 |
| switch.socket | 349/402 | 340/445 | 851/1016 |
| switch.subscribe | 347/399 | 338/442 | 844/1009 |
| switch.ack | 416/463 | 409/506 | 932/1130 |
| switch.composer | 414/477 | 404/520 | 915/1101 |
| switch.ready | 567/627 | 568/671 | 1104/1313 |
| userSwitch.directoryHeaders | 34/52 | 34/41 | 56/72 |
| userSwitch.directory | 341/371 | 341/360 | 379/445 |
| userReturn.directoryHeaders | 32/45 | 33/44 | 45/58 |
| userReturn.directory | 340/360 | 343/367 | 369/401 |
| userSwitch.ack | 146/162 | 147/158 | 136/159 |
| userReturn.ack | 148/166 | 148/165 | 138/155 |
| older.click | 38/43 | 37/56 | 67/122 |
| older.reconcileStart | 38/44 | 38/57 | 69/124 |
| older.reconcileEnd | 92/109 | 99/133 | 131/184 |
| older.commit | 129/153 | 142/183 | 283/346 |
| older.dom | 150/175 | 166/217 | 348/415 |
| older | 185/237 | 209/282 | 436/539 |

Constrained history returned 38,204 decoded bytes at median. The response usually arrived well before the commit and subsequent layout. The row rendering change avoids extra work on that path and on exit. Desktop's 2,536 ms history maximum included 2,306 ms before the click, with response end at 2,409 ms. This sample gives no evidence for changing the index or cursor.

### Authentication and reliability

Counts are observed HTTP responses in equivalent timed windows, including failed checks and cross-document reloads. The split between legs depends on when in-flight responses arrive. These counts differ from the earlier final-document fetch starts. A successful request can straddle the second click.

| Windows | 031B sessions / tickets | 031C sessions / tickets | 429 before → after | 503 before → after |
| --- | --- | --- | --- | --- |
| Five cold | 10 / 5 | 10 / 5 | 0 → 0 | 0 → 0 |
| 460 direct | 933 / 464 | 929 / 460 | 9 → 9 | 0 → 0 |
| 460 directory legs | 638 / 457 | 0 / 0 | 5 → 0 | 0 → 0 |
| 460 second clicks | 288 / 5 | 0 / 0 | 4 → 0 | 0 → 0 |
| All | 1869 / 931 | 939 / 465 | 18 → 9 | 0 → 0 |

- The document's shared Better Auth session feeds the provider and room consumers. A successful ticket requires a separate uncached identity check afterwards. Only the initial session requests saw 429 in the final runs. A document replacement cannot borrow the departed provider's authority.
- Every two-action journey reused an existing connection and observed one directory route response. The already authenticated provider could remain active. Browser history and foreground restoration continue to require current authority. A room verification can overlap a Better Auth focus fetch. Their cookie-cache policy, invalidation and cancellation differ. Across the wider warm phase, including 46 tab resumes, there were 506 regular session successes, 506 fresh successes, 460 ticket successes and nine initial limits. The separate injected ticket 503 occurred once per completed safety exercise.
- Login and initial directory setup are separate. The scripted visits reuse one identity and loopback address within each run. Two session requests per new document, focus checks every fifth pair and uninterrupted input consume the database-backed 100-request allowance with a ten-second quiet window. Neither account rotation nor pacing changes were used. The repeated direct reloads explain the concentration. These results cannot predict production rates.
- Across completed runs there were no failed or timed-out openings, failed requests, duplicate expected rows, missing live confirmations or subscription retries. D3/D4/M5/M6 each had 201 openings, two limits, two document retries and zero 503s. C2 had 121 openings, one limit, one retry and zero 503s. Cold driver times in that order were 1007/991/1034/891/1553 ms. Each of 925 visits had one server transport and one room subscription at inspection. There were 500 live confirmations. No wrong-room or unauthorised display was observed in the exercised paths. This does not establish long-term heap retention or absence of races on other devices.

#### Over five seconds

031B recorded 14 slow opening windows plus four slow directory legs. 031C recorded nine slow openings and one further long journey. Every row below is a direct return to A. Each saw a 200 document, initial session **429**, mandatory **10 s** wait, then one successful bounded fixture reload. Reload, initial session, ticket and fresh post-ticket session all returned **200**. Each row thus includes three session responses. No post-ticket retry storm was observed. Times in ms are driver through assertions and offsets within the request and browser traces. The original driver timer above ends earlier. Subscription callbacks and transport observation can arrive in adjacent turns.

| Run / trace index | Driver end | Document headers | 429 | Reload headers | Session / ticket / fresh | Socket / subscribe | ACK | Viewport | Live |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D3 / 46 | 10702 | 16 | 126 | 10200 | 10277/10321/10382 | 10402/10400 | 10496 | 10554 | 10666 |
| D3 / 92 | 10757 | 14 | 113 | 10179 | 10262/10314/10348 | 10369/10366 | 10460 | 10486 | 10646 |
| D4 / 46 | 10651 | 14 | 101 | 10177 | 10258/10303/10337 | 10360/10358 | 10452 | 10475 | 10615 |
| D4 / 92 | 10789 | 14 | 108 | 10178 | 10270/10335/10365 | 10385/10384 | 10478 | 10479 | 10658 |
| M5 / 46 | 10849 | 14 | 128 | 10211 | 10298/10360/10405 | 10428/10425 | 10537 | 10579 | 10725 |
| M5 / 92 | 10695 | 14 | 115 | 10198 | 10279/10339/10354 | 10369/10368 | 10458 | 10484 | 10642 |
| M6 / 46 | 10700 | 18 | 143 | 10230 | 10304/10349/10361 | 10375/10373 | 10427 | 10493 | 10624 |
| M6 / 92 | 10750 | 15 | 120 | 10189 | 10272/10314/10340 | 10355/10353 | 10455 | 10479 | 10633 |
| C2 / 46 | 11345 | 15 | 244 | 10298 | 10463/10577/10640 | 10692/10684 | 10904 | 10978 | 11231 |

**Unresolved D4 switch to B via directory, pair 15.** Total 5,513 ms. The directory took 4,900 ms despite HTTP 200 headers at 61 ms. Zero session or ticket responses, no 429 or 503, no cooldown. The existing socket was connected. After the second click the route headers arrived at 25 ms, subscribe at 310, unread at 365, ACK at 377, reconciliation end at 441, viewport at 463 and live UI at 563. The gap after directory headers cannot be assigned to server streaming, browser rendering or driver scheduling from these observations. Capture final response bytes, browser main-thread activity and driver scheduling together on the next reproduction. The nine server-directed delays above also remain real latency.

#### Failed and superseded attempts

One additional mobile cold attempt on this application build failed after 982 ms. The server counted two Engine.IO clients at the single-transport assertion, one room subscription, ACK at 416 ms, two successful session responses, one ticket and no timeout or limit. Across attempts on this build that makes **926 openings attempted, 925 completed, one failure, zero timeouts**. No warm samples were reached in that attempt. The extra client was not identified. This does not establish two authorised subscriptions. A diagnostic showed login could return with zero established sockets and a handshake completing 94 ms later. The fixture now separately measures one authenticated upgraded socket with no room subscriptions before leaving the dashboard and initial directory. Those waits took at most 42 ms and 31 ms respectively in the four subsequent runs. No timed room assertion was relaxed. The failed handoff remains an open reliability question.

A development trace timed out after five live messages when the latest message arrived beyond the mark-all snapshot. The fixture checks the POST and confirms a second snapshot only if the response identifies that exact remaining unread row. Earlier application qualification was superseded after regression tests found lost trigger focus and a missing IntersectionObserver fallback. Both were corrected and the complete browser series repeated. Pilots, diagnostics and older builds were kept separate from the final distributions.

### Reproduction and scope

Use the 031A disposable PostGIS and synthetic account setup above, keeping external integrations disabled. This run used PostgreSQL 17.12 on loopback port 64531 with a four CPU and 3 GiB container limit, plus Chromium 157.0.8103.79. Keep the timestamped `dist/performance/qualification/031c-*/browser.json` files private. Use new group output paths. Pool raw samples by profile, retain failures separately and inspect the traces and directory legs together. Stop on a failed command and investigate before proceeding.

```powershell
$env:CHAT_LIVE_BROWSER_WEB_URL = 'http://127.0.0.1:64532'
$env:CHAT_TUTOR_BROWSER_WEB_URL = $env:CHAT_LIVE_BROWSER_WEB_URL
$env:CHAT_LIVE_BROWSER_REALTIME_URL = 'http://localhost:64533'
$env:NEXT_PUBLIC_REALTIME_URL = $env:CHAT_LIVE_BROWSER_REALTIME_URL
$ports = @('--url','http://127.0.0.1:64532','--realtime-url','http://127.0.0.1:64533')
$run = 'qualification/031c-' + [guid]::NewGuid().ToString('N')
npm run build
npm run realtime:build
$env:CHAT_PERF_PILOT = '1'
$env:CHAT_PERF_DIRECTORY_TRACE = '0'
$env:CHAT_PERF_TRACE = '0'
foreach ($profile in 'desktop','mobile','constrained') {
    $env:CHAT_PERF_VIEWPORT = $profile
    npm run chat:perf:browser
    if ($LASTEXITCODE) { throw 'Review browser pilot' }
}
$env:CHAT_PERF_TRACE = '1'
npm run chat:perf:browser
$env:CHAT_PERF_TRACE = '0'
$env:CHAT_PERF_PILOT = '0'
foreach ($profile in 'desktop','mobile','constrained','desktop','mobile') {
    $env:CHAT_PERF_VIEWPORT = $profile
    npm run chat:perf:browser
    if ($LASTEXITCODE) { throw 'Review browser qualification failure' }
}
npm run chat:perf:qualification -- --level smoke @ports --output "$run-smoke"
npm run chat:perf:qualification -- --level moderate @ports --output "$run-moderate"
npm run chat:perf:qualification -- --level growth --high-load --max-users 250 @ports --output "$run-growth"
```

| Sampled group check | Distributed / popular p95 visibility ms | p99 ms | Confirmed | Result |
| --- | --- | --- | --- | --- |
| Final smoke | 209 / 212 | – | 45/45 | PASS |
| Final moderate, 100 at 4/s | 178 / 205 | 188 / 215 | 1440/1440 | PASS |
| Earlier growth, 250 at 6/s | 186 / 426 | 203 / 515 | 2158/2158 | PASS |

All three reports verified runtime identity and cleanup. The growth run used build `F5UqCXjBigkmRRuRTY5O5` before the browser focus and fallback corrections, with identical server code. It recorded 1,079 commits, 11 throttled pins and one throttled submission. Earlier smoke and moderate also passed with 175/182 and 187/249 ms p95. We repeated those two after the client correction. Provider reuse on client transitions was checked in Chromium. The server connection manager, delivery, fan-out and storage algorithms are unchanged. We did not repeat all-recipient, extended or soak qualification. Previous capacity limits and the qualified scope of CHAT-R72 and CHAT-R74 still apply.

### Regression checks and assessment

All command names below use `npm run` except Git. Counts reflect successful local executions by suite and may overlap. The final listed checks reported zero failures and skips.

| Check | Result |
| --- | --- |
| `lint`, `chat:typecheck`, `realtime:typecheck`, `realtime:client:typecheck`, `messaging:typecheck`, `deploy:typecheck`, `perf:typecheck` | Passed |
| `build` and `realtime:build` | Passed |
| `chat:test`, `realtime:test`, `messaging:test`, `perf:test` | 1910, 868, 548, 166 passed |
| `chat:test:db` and `realtime:test:db` | 777 and 100 passed |
| `chat:test:directory`, `chat:test:moderation`, `chat:test:live`, `chat:test:unread` | 23, 21, 12, 20 passed |
| `chat:test:replies:browser`, `chat:test:edits:browser`, `chat:test:bookmarks:browser`, `chat:test:pins:browser`, `chat:test:reactions:browser` | 25, 13, 1, 6, 1 passed |
| `chat:test:member-management`, `chat:test:invitations`, `chat:test:membership` | 23, 10, 12 passed |
| `chat:test:safeguarding`, `chat:test:safeguarding-alerts` | One each passed |
| `chat:test:assurance` | 4 assurance, 4 storage, 2 monitor and 1 browser passed. Isolated stack removed |
| `git diff --check` | Passed |

The first realtime database pass stopped three fixture groups for missing `MESSAGING_TEST_DATABASE_URL`. A separate disposable messaging database enabled the complete run. The moderation reporter refused to overwrite earlier evidence. A unique `CHAT_MODERATION_BROWSER_OUTPUT` preserved it. Two attempts at unread scenario K3 timed out waiting 20 seconds for live status. A local status-only probe captured a ticket 429 specifying 22 seconds. The functional fixture now allows a single bounded extension by the actual ticket deadline only after that specific response and a timeout. The same 22-second deadline was observed on the passing run. This test-only change leaves performance timings untouched. All four disposable databases had zero residual fixture schemas and no active clients on teardown. The container and volume were removed.

The browser safety checks cover history, draft reset, leaving during reconciliation, removal, suspension, ticket failure and recovery, and first and subsequent menu use with exact keyboard focus return. Deterministic tests cover independent identity cancellation, invalidation, mandatory fresh checks, failure cleanup, retry deadlines and missing or late readiness observations. The change adds no cross-session cache, server socket or database migration.

**CHAT-R73 — PARTIALLY RESOLVED.** Pooled latency targets passed. Reliability remains open because of the unexplained directory delay and cold transport overlap. Investigate those with correlated timing and transport lifetime evidence. Keep the mandatory cooldowns, report the constrained direct reload limitation and retain PR #26 in draft for independent review.
