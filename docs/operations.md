# Daleel Operations

Daleel Operations gives a customer a persistent queue and a review console for work sent to third-party agents. An operator connects a supplier, receives tickets, reviews finalized ownership and key changes, and releases selected work. The supplier's verified execution receipt and the customer’s approval decision appear in the audit trail.

## Run the local workflow

Use a patched Node.js 24 release. The source launchers require at least 24.2.0 and the release is tested with 24.23.0. From the repository root, install both workspaces and start the local practice workflow in one terminal. [Node.js entry-point support](https://nodejs.org/download/release/v24.4.0/docs/api/esm.html#importmetamain)

```powershell
npm ci
npm ci --prefix demo-ui
npm run operations:console
```

Open the printed `/operations` URL, usually `http://127.0.0.1:3000/operations`. The launcher validates the production console against the fixture before reporting readiness. It binds both services to loopback, provisions the fixture credential internally, and stops both on Ctrl+C. After compiling, run `node scripts/operations-console.mjs --ui-port 0 --directory .daleel-private/operations-practice` to use an available port and a separate practice state directory.

### Run the development servers separately

For HMR, run the Operations backend and keep that terminal open.

```powershell
npm ci
npm run build
npm run operations
```

From a second terminal in the same checkout, start the SvelteKit console.

```powershell
npm --prefix demo-ui ci
npm --prefix demo-ui run dev
```

Open the console at `/operations`, usually `http://127.0.0.1:5173/operations`. The default backend uses `http://127.0.0.1:4410` and connects a local Support triage supplier on first launch. The demo has fictional actors, a simulated ledger, real Ed25519 proofs, and encrypted deliveries to a real loopback HTTP supplier. Its known fixture tokens are limited to that local workflow.

1. Queue a synthetic ticket and release it under the original operator. Open the job history to see the resulting receipt.
2. Queue two more synthetic tickets. Advance the fixture to the finalized transfer and confirm both are held. This step clears the outgoing key.
3. Advance to the successor binding. Review the finalized successor account and key, and record the reason for approving them. Approval changes authority without dispatching any jobs.
4. Select one job and release it. Its receipt arrives while the other job stays held. Restart the service using the same data directory to see the remaining job, approval and receipts again.

The fixture saves state under `.daleel-private/operations` by default. It retains the original loopback supplier port so a saved route remains usable after restart. Run `node scripts/operations.mjs --directory .daleel-private/operations-practice` to start a separate exercise.

## Connect a real Testnet supplier

The deployed profile reads Concordium Testnet and accepts only supplier origins explicitly listed by the customer administrator. The supplier must offer the [Daleel proof and encrypted delivery protocol](protocol.md) on HTTPS. The [provider example](../examples/provider/serve.mjs) runs that endpoint against real finalized Testnet authority. Both sides agree on the same chain coordinates, initial checkpoint, route, tenant and action before enrollment.

Use a private environment file or your deployment's secret store. Supply these settings to the backend.

| Setting | Purpose |
| --- | --- |
| `DALEEL_OPERATIONS_TENANT_ID` | Customer tenant identifier provisioned with the supplier. |
| `DALEEL_OPERATIONS_TOKEN` | Dedicated URL-safe operator secret of at least 32 characters. Use the same secret on the SvelteKit server. |
| `DALEEL_OPERATIONS_OPERATORS_FILE` | Alternative to the shared token. Configure distinct named credentials for administrators, reviewers, dispatchers, and observers. |
| `DALEEL_OPERATIONS_STORAGE_KEY` | Random 32-byte key encoded as 64 hexadecimal characters. Keep the key with your secret backups so queued work can be restored. |
| `DALEEL_OPERATIONS_STORAGE_KEY_FILE` | Alternative to the inline key. Use a private file containing the same 64-character value and configure just one key source. |
| `DALEEL_OPERATIONS_SUPPLIER_ORIGINS` | Comma-separated trusted HTTPS origins. Example `https://supplier.example.com`. |
| `DALEEL_OPERATIONS_DIR` | Optional private state directory. The default is `.daleel-private/operations-testnet`. |
| `DALEEL_OPERATIONS_INTAKE_FILE` | Optional private file containing an array of `{ "routeId": "support-triage", "token": "..." }`. Give each upstream connector a distinct random token. |
| `DALEEL_OPERATIONS_RELOAD_INTAKE` | Set to `1` to reload atomic replacements of `DALEEL_OPERATIONS_INTAKE_FILE`. Defaults to `0`, which reads the bindings once at startup. |
| `DALEEL_GRPC_HOST`, `DALEEL_GRPC_PORT` | Optional customer-operated TLS gRPC node for the pinned Testnet deployment. |

Use [named Operations operators](operations-operators.md) when the buyer's review and dispatch responsibilities belong to different people. In named mode the console server uses one of the configured named credentials.

```powershell
node --env-file=.env scripts/operations.mjs --profile testnet
```

Configure the SvelteKit server with `DALEEL_OPERATIONS_URL` if the backend uses a different loopback port. For direct local access, pass `DALEEL_OPERATIONS_TOKEN` as a server-side secret, set `HOST=127.0.0.1` and set `ORIGIN` to the local browser origin, for example `http://127.0.0.1:3000`. For a private team pilot, connect the console to the buyer’s [OIDC proxy](operations-oidc.md) so each operator uses their own permissions and audit identity.

From the console, connect the approved HTTPS supplier by entering its route configuration and provisioned bearer token. Use `ConcordiumTestnetReader` to obtain the chain coordinates and confirmed binding, and agree on those with the supplier. Use the [typed route-policy example](../examples/route-policy.example.json) as a starting point. Keep ticket bodies in the payload and use subject labels that are suitable for the operator queue.

The supplier can export an offer from its approved route file. The offer contains the route’s bearer token, so share it through a private channel and keep the copy outside the public repository. Daleel verifies the supplier proof during connection.

An Operations offer enrolls the original binding. The customer grants successor approval inside the console after observing the finalized change. On an older route that already has a static successor option, Operations still requires the customer's review before release.

If the same registered agent moves to a new HTTPS origin, [stage and approve the successor endpoint](operations-successor-endpoint.md) on the existing route to keep the buyer's held queue and intake binding.

Set `DALEEL_OPERATIONS_REQUIRE_VERIFIED_CANARY=1` to [require one signed canary receipt](operations-canary.md) before sending a batch under a reviewed successor approval.

Use the [supplier runtime probe](operations-probe.md) to verify an offer before enrollment. Approval also verifies that the supplier endpoint controls the reviewed runtime key and checks the finalized binding again before recording the decision. This proof uses metadata and keeps queued job bodies inside the buyer's queue.

```powershell
node --env-file=.env scripts/operations-offer.mjs --name "Support triage" `
  --policy .daleel-private/route-policy.json --out .daleel-private/connection-offer.json
```

## Send jobs from an existing system

Enable a route-bound intake token and use `POST /v1/operations/intake` with `Authorization: Bearer …` and `Content-Type: application/json`. The server assigns the configured route to the intake token. For a local fixture, the token is `daleel-operations-fixture-intake`.

Zendesk administrators can connect the [signed ticket intake adapter](zendesk.md) to queue minimal ticket metadata without an API token. Use the generic intake API below for other source systems.

Intercom administrators can use the [signed ticket creation adapter](intercom.md) to queue minimal metadata from one dedicated ticket type.

When connecting a supplier, the buyer can set an [intake contract](operations-intake-contracts.md) declaring exactly which metadata fields this route may receive. The queue validates that contract before storing new work, and the review can identify the immutable contract alongside the successor binding.

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4410/v1/operations/intake `
  -Headers @{ Authorization = 'Bearer daleel-operations-fixture-intake' } `
  -ContentType application/json -InFile examples/operations/ticket.example.json
```

Reuse the same stable `requestId` for a retry of the same payload, such as the source system's ticket ID. Use a distinct request ID for distinct work. Intake queues work for operator release. The intake credential cannot observe or approve a handover, release jobs, or read the operator snapshot.

Keep the job UUID from the intake acknowledgement. The same route-bound credential can [check that job’s status](operations-intake-status.md) without operator access.

### Rotate an intake credential without restarting Operations

Start the backend with `DALEEL_OPERATIONS_RELOAD_INTAKE=1` and `DALEEL_OPERATIONS_INTAKE_FILE` set to the private JSON file on a local filesystem that exposes file identities, such as NTFS. Restrict access to the file and its parent directory. The backend accepts a UTF-8 JSON array of up to 100 bindings in a file up to 64 KiB. Each entry contains only `routeId` and `token`. Secrets must be unique across intake and operator credentials.

1. Write the complete new configuration to a private staged file in the same directory. Generate a fresh token for the source and keep the unrelated bindings. Remove a binding to revoke it. An empty array revokes all intake credentials.
2. Close the staged file and publish it from the Daleel source checkout. Operations may have the live file open briefly. On Windows the command waits 100 ms between attempts after a sharing error and makes up to 20 attempts. If publication fails, keep the current file in place and retry once the lock or permission issue is resolved.

   ```sh
   node scripts/operations-publish-intake.mjs .daleel-private/intake-next.json .daleel-private/intake.json
   ```

3. Wait for `Operations applied an intake credential file replacement.` Operations polls once per second and checks two consecutive reads. Normally confirmation takes one to two polling intervals plus local I/O. A Windows NTFS rehearsal confirmed one replacement in 1.6 seconds. In-place edits and invalid replacements leave the previous bindings active and log a configuration error without credentials. Confirm the new token with the [source preflight](operations-intake-client.md#check-a-connector-preset-before-going-live), then restart the source connector with its new token. Restart the launcher if that source runs in the [managed source stack](source-stack.md).

To avoid a gap during planned rotation, stage both old and new tokens on the same route, switch the source after the new binding is confirmed, then replace the file again to remove the old token. For revocation, skip the overlap window and remove the token in the first replacement. After confirmation, new requests using removed tokens receive HTTP `401`. Requests that already passed authentication can finish under the route they were assigned. Queued work and operator credentials remain available.

The operator API can page through the whole queue using `GET /v1/operations/queue`. Use `routeId` to select a supplier and `status` to filter jobs. Each page returns route-wide counts by status and a `nextCursor` to use with the same filters. Pages contain 30 jobs by default and accept `limit` from 1 to 100. New jobs above the current page are visible on refresh. The console uses the compact snapshot for route state and recent activity.

Use an operator credential with `GET /v1/operations/job?routeId=support-triage&jobId=<job-uuid>` to open a job outside the visible page. Supply `requestId` instead of `jobId` to find the job by its exact case-sensitive source request ID. The response contains the same details as an operator queue row. An unmatched ID returns `404 JOB_NOT_FOUND`.

To leave a supplier, [drain and retire its route](operations-lifecycle.md). Draining stops new intake while operators finish existing work. Retirement clears the locally stored supplier credential and keeps receipts and history accessible.

`GET /v1/operations/audit` retrieves the operator's local activity history. Filter by `routeId`, `jobId`, or both. The response lists newest records first and returns a `nextCursor` for older records under the same filters. The default page size is 30 and `limit` may be 1 to 100. Job payloads and subject fields stay out of activity responses. Operator notes are included here for local investigation. For sharing evidence outside the operator console, use the signed, redacted export.

`GET /v1/operations/fleet` summarizes each supplier route in one operator read. It returns every status count and the creation time of the oldest queued, held, dispatching, or uncertain job. The oldest time is `null` when every job on the route is settled. The overview includes empty and retired routes and reads only indexed queue metadata.

### Queue measurement

Run `npm run build` followed by `npm run operations:benchmark -- --jobs 30000 --routes 4 --samples 100`. The command creates a separate temporary database, loads synthetic tickets with the real storage API, measures the HTTP endpoints on loopback, and removes the temporary test data.

| Local December 8, 2026 run | Median | p95 | Mean response bytes |
| --- | ---: | ---: | ---: |
| Legacy fleet snapshot | 7.37 ms | 12.63 ms | 76,754 |
| Compact snapshot and 30 held jobs on one route | 4.54 ms | 8.47 ms | 19,395 |
| Same scoped view during concurrent intake | 7.30 ms | 13.41 ms | 19,091 |
| Concurrent intake acknowledgement | 7.75 ms | 14.70 ms | 81 |

This measures 100 warm loopback requests per scenario on Windows with Node 24.23.0, SQLite 3.54.1, and local WAL storage. The response projections differ because the scoped view requests fewer rows and reports route-wide totals. Network, supplier, and chain latency are outside this benchmark.

## Recovery and evidence

Use the [paired backup and restore procedure](operations-recovery.md) to keep the queue and authorization ledgers consistent. Restored deployments start with paused supplier routes.

Operations encrypts queued payloads and supplier tokens at rest. It shares authorized supplier trust between the queued operation and the existing final dispatch gate so a reviewed approval remains bounded to the observed owner, runtime key, custody revision and attachment revision. An approval expires and never triggers automatic delivery. Jobs whose completion is uncertain remain in review. Confirm the supplier outcome before recording its receipt or closing the job.

For a queued or held job you no longer intend to release, use **Close without sending** and record a reason. Closing removes the queued payload and keeps the audit event and idempotency record. A closed job cannot later be released. If a dispatch is already in progress, wait for its result before taking action.

When the supplier committed a signed receipt but its reply was lost, ask the supplier for the archived receipt from the original attempt. Submit its compact JWS to `POST /v1/operations/action` as `{ "type": "reconcile", "jobId": "<Daleel job ID>", "signedReceipt": "<compact JWS>" }` with the operator credential. Daleel verifies the file against its saved historical signing key and original encrypted attempt. It records the delivery and keeps the original evidence ID and block. Imports never resend work, and an unverifiable file leaves the job uncertain. Legacy or pending attempts may still need manual reconciliation. [Signed receipt protocol](protocol.md#signed-completion-receipts)

After approving a handover, download signed evidence from the route in the console or request `GET /v1/operations/evidence?routeId=support-triage` with the Operations operator token. The request defaults to the latest approval. To export an earlier approval, get its `successor_approved` event ID from the route audit and add `&approvalEventId=123`. A valid ID that does not identify an approval on that route returns HTTP `404`. The trusted SDK accepts the same optional ID as `operations.handoverEvidence(routeId, approvalEventId)`.

The export records the selected approval’s destination, its immediately preceding binding, and the observed checkpoint. The timeline ends at the next approval, the next observed binding change, or approval expiry, whichever occurs first. It includes up to 500 audit records and marks capped or incomplete legacy timelines as truncated. The signed format includes opaque job and verified supplier receipt IDs and leaves out queue subjects, payloads, raw intake IDs, private notes and manually entered receipts.

Verify the downloaded file and decode the readable report. Share the deployment fingerprint through a trusted channel before an audit and pin it at verification time. The deployment derives its signing key from its storage key and database salt with a separate key derivation context. Keep the database and key together across backup and restore.

```powershell
npm run operations:evidence -- ./daleel-handover.json --fingerprint sha256:<fingerprint>
```

The browser verifier is also available at `/verify` on the built console. Open the page, choose the export and optionally enter an independently obtained signing fingerprint. The browser verifies the file locally using Ed25519. Other applications can integrate the portable verifier with `verifyHandoverEvidenceWeb` from `@malawadd/daleel/evidence-web`.

With an embedded key alone, both verifiers check file integrity under the key carried in the file. Supplying a fingerprint established independently authenticates the signing key. Use `--check-testnet` for the CLI to corroborate the reported owner and runtime key at the finalized checkpoints. [Evidence verification guide](verify-handover.md)

The live monitor checks finalized authority using a 20-second default interval. `DALEEL_OPERATIONS_MONITOR_MS` can be set from 15000 through 120000. When catching up, the route review records the verified checkpoint and observed target in its `history` field while delivery stays held. A release independently checks current finalized state and obtains a new supplier proof. For known Testnet receipts, see the [public evidence and cold-history behavior](testnet.md).

Run `npm run operations:verify` to check the recorded transfer, binding and delivery checkpoints directly against the public Testnet node. The verifier uses public, read-only node calls.

Run the HTTP workflow regression from the root after building.

```powershell
node --test test/operations-e2e.test.mjs
```

The opt-in live rehearsal uses two existing funded Testnet operator accounts, OpenSSL, and a fresh session name. It signs the agent registration, a transfer, and the successor attachment through the existing Testnet rehearsal tooling. The customer service connects to a locally trusted HTTPS supplier, restarts while two jobs are held, rejects a stale review, and releases one selected job to the approved successor. The normal test suite uses the local fixture.

```powershell
node scripts/operations-testnet.mjs --write-testnet --session my-new-live-run --evidence my-operations-evidence.json
```

The December 8, 2026 run verified the workflow on Testnet agent **2006**. Its public record includes both supplier receipts, the reviewed successor and the held job that the operator deferred. [Operations verification record](operations-testnet-evidence.json) · [Transfer on CCDExplorer](https://ccdexplorer.io/testnet/transaction/85089015df99f57c7a1629592f0fb11b6af000fb7cac378e6e31d35c3b81f9c1)

Use `--lost-reply` with a new Testnet session to add a deliberately interrupted HTTPS response after the original supplier commits a signed receipt. On agent **2044**, the buyer verified the archived receipt after successor reattachment and preserved the original delivery checkpoint. The supplier recorded one execution for the reconciled job. The reviewed successor then received one selected job and the remaining job stayed held. Run `npm run operations:verify -- docs/operations-historical-receipt-evidence.json` to check the public Testnet transitions and authority at each recorded receipt. [Historical receipt rehearsal](operations-historical-receipt-evidence.json)
