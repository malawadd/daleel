# Operations queue and fleet performance

Fleet and queue responses use exact SQLite counts by route and job status. Inserts, deletions, and status changes update those counts in the same transaction as the job. Counts roll back with the job on failure. Fleet computes an open item's age from its original creation time and gets the oldest item by seeking into the existing job index for each nonempty open status. The fleet query includes empty and retired routes and returns the same fields.

Opening an older Operations database builds the counts once from existing jobs before the listener starts. The migration runs within the startup write transaction after key validation. New databases and later opens already have the count table and triggers. Paired backups capture the count table with the job ledger. A backup from an earlier release is backfilled when first opened with this version.

## Reproduce locally

From an installed checkout, run the following commands. Each run gets a new synthetic pair of SQLite files under the system temporary directory, starts a loopback server on an ephemeral port, and cleans up on exit. The full seed commits each job through the store and can take several minutes on a disk with high sync latency.

```sh
npm run build
node scripts/operations-fleet-benchmark.mjs --quick
node scripts/operations-fleet-benchmark.mjs
```

The full case seeds 100,000 jobs across eight active routes, one retired route with 500 closed jobs, and one empty route. Active routes receive 45,000, 12,000, 11,000, 9,000, 7,500, 7,000, 4,500, and 3,500 jobs. Each active route has 60% held jobs, and the largest has 20 uncertain jobs. Use the same Node and storage volume when comparing versions. The quick case uses 1,000 jobs and fewer samples to verify the setup.

Each candidate is exercised with 100 named operator credentials and eight distinct route-bound intake credentials. The benchmark takes 100 warm measurements for each isolated read and 60 measurements for each concurrent workload. Each concurrent wave starts eight operator views and eight intake requests. A view requests the compact snapshot and its operator metadata, then loads a 30-job held page or fetches fleet counts with its initial reads. The mixed workload places four views in the queue and four in the fleet. The queue-only workload places all eight in the queue.

For the matched comparisons below, both versions start from copies of the same synthetic database. The stock version is `6c19bfecddb5de537c730eba7dbe1ed9de7ea5ef`. The candidate overlays only the count migration, triggers, and read queries. Initial fixture creation for this comparison batched synthetic seeding and checkpointed both databases before copying them. All HTTP writes sampled below use normal store transactions with `journal_mode=WAL` and `synchronous=FULL` on both versions. Each measured database ends with exactly 101,024 jobs, including timed and warm-up writes.

## Matched results

These measurements used an Intel Core i7-8550U with eight logical CPUs on Windows, Node 24.22.3, and SQLite 3.54.1. The second pass ran the candidate first using another pair of fresh copies. Timings include reading and parsing the HTTP bodies.

| Measurement | Pass 1 stock → candidate, p95 ms | Pass 2 stock → candidate, p95 ms | Mean body bytes |
| --- | ---: | ---: | ---: |
| Isolated fleet status | 55.69 → 3.95 | 99.12 → 4.01 | 1,482 |
| Largest route, 30 held jobs | 23.96 → 5.17 | 45.64 → 7.20 | 13,754 |
| Largest route, 20 uncertain jobs | 20.23 → 5.01 | 42.78 → 5.77 | 6,863 |
| Isolated compact snapshot | 5.95 → 5.60 | 6.69 → 6.65 | 14,968 |
| Mixed fleet and queue, entire wave | 606.02 → 186.10 | 510.87 → 184.64 | 178,784 |
| Intake during mixed wave | 517.83 → 158.37 | 450.66 → 155.83 | 81 |
| Queue only, entire wave | 208.24 → 241.45 | 254.47 → 147.94 | 227,360 |
| Intake during queue-only wave | 109.67 → 194.40 | 154.72 → 105.89 | 81 |

The stable gains were in fleet work and large-route reads. Queue-only timings moved in both directions across the two passes. Every status-count update adds a small write to the existing job transaction. On the two copies, first opening the old store took 12–19 ms and first opening the same data with migration took 51–151 ms. The main queue files ended near 158 MB with about 4.2 MB of WAL in each case. These metrics cover local HTTP, authentication, and disk I/O with synthetic data. They exclude browser rendering, OIDC token validation, TLS, supplier calls, and Concordium network calls.

## Verify consistency

The stock fleet query plan reports `SCAN ops_jobs USING COVERING INDEX ops_jobs_by_route_status_creation`. With stored counts, the fleet reads status rows using `SEARCH counts USING PRIMARY KEY (route_id=?)`. It then uses `SEARCH ops_jobs USING COVERING INDEX ops_jobs_by_route_status_creation (route_id=? AND status=?)` to find the first creation timestamp per nonempty open status. The scoped queue count also searches the count table by route.

The job-count regression test checks those plans, compares fleet and queue results through status changes and transaction rollback, kills a writer after one commit and during another transaction, and restores current and older paired backups. Older backups receive the count table on open and restored routes start paused.

## Workspace updates

Visible Testnet queue and overview tabs wait for a change on the authenticated Operations endpoint. The listener returns only an opaque revision and holds a request for at most about eight seconds. It accepts up to 32 parked reads and checks both SQLite ledgers every 250 ms through one sampler while any are waiting. The revision combines each connection’s local row-change counter with its view of other connections’ commits. A new listener starts with a fresh revision namespace. Either ledger can wake a browser, including after a harmless write or an authority-monitor observation. Every workspace read and action still checks operator access, and release still goes through the existing authority and supplier proof checks. [SQLite local change counter](https://sqlite.org/c3ref/total_changes.html) · [SQLite external change detection](https://sqlite.org/pragma.html#pragma_data_version)

The console takes a revision before its first catch-up read and uses the same authenticated, scoped workspace read when it sees a change. During a burst it leaves at least one second between completed refreshes and captures the newest revision before fetching. It also refreshes operator permissions roughly every 12 seconds and rereads the workspace periodically even during quiet periods. Hidden tabs and open dialogs pause updates. The four-second foreground poll remains available when the notification path fails. Browsers that support Web Locks only park one request per origin, so additional tabs can use timed polling without exhausting the browser’s HTTP connections. [Web Locks API](https://w3c.github.io/web-locks/)

A single matched Edge run compared the first four-second polling implementation (`e762aaa`) with change notifications. Both production SvelteKit builds used one named operator, 64 initial durable jobs, and the same Testnet-shaped local fixture with 75 ms added per bridged read. Idle counts cover 26.5 seconds after initial page loading. Byte totals count completed uncompressed backend response bodies.

| Measurement | Four-second poll | Change notifications |
| --- | ---: | ---: |
| Private Operations requests while idle | 18 | 8 |
| Workspace snapshot reads while idle | 6 | 1 |
| Response body bytes while idle | 49,578 | 8,873 |
| Committed job to visible queue row | 4.03 s | 1.42 s |

An eight-job burst used one workspace read. With the notification path unavailable, the observed update took 4.48 seconds. The quiet sample excludes Testnet monitor activity. Background writes can wake waiting consoles, and the hosted OIDC gateway adds its own operator lookup. These results describe the test host and workload.

## Authority checks across routes

One monitor tick observes up to three independent routes at once. It saves each verified observation as it completes, and a failed lookup holds its own route. Each buyer and supplier continues making finalized checks for dispatch. An identical authority state leaves its current SQLite revision in place, and a writer with an older revision must read the current state again.

Five local runs used twelve routes with real SQLite state. A synthetic reader delayed the first route by 360 ms and the others by 40 ms. Median time to record the first unrelated route’s hold fell from 421 ms with serial reads to 53 ms with three polling lanes. Median time to finish the complete tick fell from 891 ms to 373 ms. The artificial reader isolates scheduling and SQLite. Network and registry timings depend on the buyer’s node. Run `node --test test/operations-monitor-concurrency.test.mjs` from a built checkout to exercise independent holds, overlapping ticks, and shutdown.

## Large route holds and webhook intake

### Concurrent intake commits

Operations groups ready intake requests in batches of up to 16 on the next event-loop turn. It responds only after the full SQLite commit. Each request keeps its own intake contract, held status, audit records, and exact request-ID deduplication. A database failure rolls back the batch. Operations admits up to 32 waiting requests per route and 128 across the listener. At either limit the API returns `503 INTAKE_BUSY` with `Retry-After: 1`. Retry with the original request ID. The job store still uses `synchronous=FULL`.

Run `node scripts/operations-fleet-benchmark.mjs --quick --burst` from a built checkout. This measures 100 serial acknowledgements and 60 bursts of 16 authenticated HTTP writes across eight routes, with one fleet read per burst. Two passes used the same Node 24.23.0, SQLite 3.54.1, Windows host, and local disk. The baseline was `6ad5627`; the batch checkout was `6742061`. The order was batch, baseline, baseline, batch. Each run verified the final job count.

| Local p95 | First comparison, baseline → batch | Reversed order, baseline → batch |
| --- | ---: | ---: |
| Concurrent intake acknowledgement | 338.40 → 38.54 ms | 145.37 → 35.55 ms |
| Fleet read during a burst | 335.99 → 36.44 ms | 143.36 → 32.95 ms |
| Whole 16-write burst and fleet read | 340.50 → 40.21 ms | 146.26 → 36.40 ms |
| Serial intake acknowledgement | 63.64 → 4.73 ms | 4.55 → 3.98 ms |

The serial baseline varied with disk activity. These local numbers cover authenticated intake through durable queue acceptance. Measure remote webhook and supplier delivery separately in the buyer’s deployment.

A separate pipelined loopback check sent 128 requests to one route while a second route made a new request and a duplicate. The busy route exceeded its 32-request share. The second route received a `201` and a `200` for the same job. Reopening SQLite preserved that job and its original ID. If all routes together fill the deployment limit, callers can retry after a capacity slot becomes free.

### Loopback connection reuse

The SDK and signed connector forwarding use a bounded, proxy-free HTTP pool for short loopback calls. The workspace change wait uses its own socket. Each request carries its own route bearer. A reset still returns an error to the caller so an uncertain acknowledgement can be resolved by source request ID.

Two order-reversed SDK comparisons made 240 measured serial status reads, 30 bursts of eight writes, and 15 read warmups against the same in-memory Operations listener on Windows and Node 24.23.0. Each pass started with no open sockets. The number of new TCP connections dropped from 495 to 8 per pass. Median status reads went from 2.83 to 1.22 ms and from 2.08 to 1.01 ms. Median write acknowledgement went from 20.22 to 14.35 ms and from 18.38 to 12.27 ms. Write p95 rose from 34.5 to 38.9 ms and from 29.72 to 40.96 ms in this repeat. Disk-backed durability and network latency need separate measurement. [Node HTTP agent behavior](https://nodejs.org/download/release/latest-v24.x/docs/api/http.html#class-httpagent)

### Background queue holds

Operations saves the observed custody stop or local pause before converting existing jobs. The pause action acknowledges after its first bounded write. The service writes up to 64 jobs at a time, yields to incoming requests between transactions, and stops the old work when a new review or route version takes over. Each transaction stores its job state, queue counts, and encrypted audit entries together. During this transition, some existing rows can still appear queued under a route that has already stopped releases. New intake on that route writes its own held job and audits atomically. On restart, the service uses the saved hold condition to pick up remaining rows.

### Run the hold benchmark locally

From a release checkout with its normal project dependencies installed, build and run the benchmark with Node 24. The quick check uses 512 queued jobs and four signed first attempts per source. The full stress run uses 100,000 queued jobs and eight first attempts per source. Choose `--full` explicitly. Seeding the full queue commits one job at a time and can take several minutes before the timed pause begins.

```sh
npm run build
node scripts/operations-hold-benchmark.mjs --quick
node scripts/operations-hold-benchmark.mjs --full
```

The runner creates temporary SQLite databases and uses only loopback HTTP, synthetic signed Intercom and Dixa events, and generated local credentials. Operations runs in a separate process from the webhook listeners. A warm-up Intercom delivery adds one job before the pause. As Operations begins marking the backlog, the runner sends the Intercom burst to the paused route and the Dixa burst to an independent route. It records pause and fleet acknowledgement times and the time to finish marking the backlog. After replay and reopening SQLite, it checks exact job counts, one encrypted hold audit per held job, one queue audit per Dixa job, and one job per source event. It removes its temporary state after the run. This workload exercises both connector implementations without vendor accounts or public network access. You can repeat it from a compatible tagged checkout on the same host and runtime to compare runs under the same settings.

One full run of the public runner used Node 24.22.3 and SQLite 3.54.1 on Windows with an Intel Core i7-8550U. Seeding took 12.1 minutes. The timed portion produced these results.

| Measurement | Full run |
| --- | ---: |
| Pause API acknowledgement | 48.57 ms |
| Fleet read | 77.21 ms |
| Signed Intercom first attempts | 8 of 8, HTTP 202 in 56.26–88.28 ms |
| Signed Dixa first attempts | 8 of 8, HTTP 200 in 61.56–94.02 ms |
| Backlog materialization | 99.26 s over 1,563 batches |
| Slowest hold batch | 2.13 s |

All 16 signed replays kept their existing job IDs. Reopening the databases confirmed 100,009 held jobs, zero queued jobs on the paused route, one encrypted hold audit for each held job, and eight queued jobs with eight queue audits on the independent route.

### Seven providers during a 100,000-job hold

A December 9, 2026 local rehearsal used the source stack and seven separate connector processes on Windows with Node 24.23.0. It seeded 100,000 synthetic Jira items in a disk-backed database with full durability. While the Jira route began its hold, it sent six waves of 56 concurrent authenticated events, eight per source per wave. Each event was signed or authenticated as its adapter expects. The six other routes kept accepting new queued items. The source requests only went to loopback listeners.

| Measurement | Observed |
| --- | ---: |
| Pause completed and the background hold started | 131 ms |
| First delivery accepted | 336 of 336 |
| Per-source acknowledgement p95 | 1.23–1.36 s |
| Slowest first delivery | 1.36 s |
| All Jira rows settled into held state | 105.1 s |

All 336 replays were acknowledged as duplicates. Reopening SQLite showed 100,048 held Jira jobs with one hold audit per job, plus 48 queued jobs on each of the six independent routes. This test used synthetic source events and no public network. It measures connector acknowledgement during a large hold and does not measure vendor delivery or supplier execution. The table above the benchmark measures a separate, smaller authenticated intake workload. [Recorded per-source results](operations-seven-source-performance.json) · [Multi-source launch setup](source-stack.md)

### Matched hold measurements

A matched check replayed a synthetic route with 100,000 queued jobs from identical SQLite files. The Operations server and signed Intercom connector ran in separate processes on the same Node 24.22.3 and SQLite 3.54.1 Windows host. During the same pause, eight signed Intercom notifications arrived on the paused route, eight route-bound requests reached a different route, and a named observer requested the fleet. This measured local HTTP with full WAL transaction durability.

| Measurement | Single transaction | Bounded hold |
| --- | ---: | ---: |
| Pause API acknowledgement | 40.79 s | 29 ms |
| Signed Intercom notifications accepted on first attempt | 0 of 8 | 8 of 8 |
| Signed Intercom response time | 2.51–2.52 s, HTTP 503 | 25–1,835 ms, HTTP 202 |
| Intake acknowledgement on the other route | 40.77–40.80 s | 17–1,824 ms |
| Fleet read | 40.79 s | 43 ms |
| All preexisting jobs recorded as held | 40.77 s | 94.85 s |

The connector allows 2.5 seconds for its Operations write within Intercom's five-second acknowledgement window. All retries retained one job each. The bounded run completed 1,563 batches and recorded exactly 100,009 held jobs and matching audits, including one warm-up and eight measured events. Its slowest individual batch was 2.18 seconds on this host. Batching trades total backlog completion time for availability of intake and reads, so a slow storage device can still cause retries. These are single matched local runs with small ticket metadata. [Intercom webhook delivery guidance](https://developers.intercom.com/docs/references/2.14/webhooks/webhook-models)

A later matched repeat used copies of one regenerated fixture on the same host and runtime. The single-transaction baseline was `6fcb019` and the direct-loopback checkout was `ed94b57`. The second route received plain route-bound intake in this historical comparison. Both reopened with 100,009 distinct held jobs and matching encrypted hold audits.

| Measurement | Single transaction | Direct loopback with bounded hold |
| --- | ---: | ---: |
| Pause API acknowledgement | 51.07 s | 28 ms |
| Signed Intercom first-attempt successes | 0 of 8 | 8 of 8 |
| Signed Intercom response time | 2.51–2.54 s, HTTP 503 | 28–989 ms, HTTP 202 |
| Intake acknowledgement on the other route | 50.94–51.04 s | 17–971 ms |
| Fleet read | 51.03 s | 43 ms |
| All preexisting jobs recorded as held | 51.00 s | 83.96 s |

An additional current-checkout run sent eight signed Intercom events and eight signed Dixa events. Each connector accepted seven on the first attempt and returned one `503` near its 2.5-second intake timeout. Both timed-out deliveries were already durable when replayed, and their replays retained the existing jobs.

### Hold batch size

One same-seed comparison with concurrent signed Intercom and Dixa input recorded all 16 first-attempt successes at both batch sizes.

| Measurement | 32 jobs per transaction | 64 jobs per transaction |
| --- | ---: | ---: |
| Slowest first Intercom acknowledgement | 100 ms | 371 ms |
| Slowest first Dixa acknowledgement | 104 ms | 368 ms |
| Slowest hold transaction | 3.97 s | 5.57 s |
| Time to finish the background hold | 115.82 s | 140.61 s |

An instrumented second comparison captured the first 384 hold transactions at each size with WAL, `synchronous=FULL`, and SQLite’s 1,000-page autocheckpoint threshold. The 32-row trial’s slowest chunk spent 3.59 of 3.60 seconds in `COMMIT` and backfilled 1,065 WAL frames. The 64-row trial’s slowest chunk spent 1.55 of 1.57 seconds in an ordinary `COMMIT`. The first-attempt latency ordering reversed in that comparison, and median host CPU usage during the samples was 95% for 32 rows and 35% for 64. Longest delays occurred in `COMMIT` in both checkpoint cases. The latency reversal and different host loads make the batch-size effect inconclusive. Daleel uses 64 jobs per hold transaction. [SQLite WAL checkpoint and sync behavior](https://sqlite.org/wal.html#performance_considerations)
