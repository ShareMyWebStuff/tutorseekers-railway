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
