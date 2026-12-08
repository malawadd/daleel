# TypeScript client for Operations intake

Use `createOperationsIntakeClient` in a trusted Node.js service to enqueue work and check a job from its source system. The client uses one Operations origin and one route-bound intake token. It accepts HTTPS or literal loopback HTTP through `127.0.0.1` or `[::1]`. Keep the token in server-side configuration.

For direct HTTP integrations or client generation, use the [Operations intake OpenAPI 3.1 contract](operations-intake.openapi.json).

```typescript
import { createOperationsIntakeClient } from '@malawadd/daleel';

const intake = createOperationsIntakeClient({
  origin: 'http://127.0.0.1:4410',
  intakeToken: process.env.DALEEL_INTAKE_TOKEN!,
  timeoutMs: 5000,
});

const accepted = await intake.enqueue({
  requestId: 'support:ticket-5158',
  subject: 'Ticket 5158',
  payload: { ticketId: '5158', eventType: 'ticket.created' },
});

const job = await intake.status(accepted.id, { signal: AbortSignal.timeout(3000) });
console.log(job.id, job.status, new Date(job.updatedAt).toISOString());
```

`enqueue` returns `{ id, status, duplicate }`. Save the ID from this acknowledgement in the originating system. `status` returns `{ id, status, updatedAt }` with the Operations update time in Unix milliseconds. Each request has a deadline that covers response reading. The default is 10 seconds, configurable from 1 to 30,000 milliseconds. Either method also accepts a caller cancellation signal.

The client follows the configured origin only, rejects redirects, and validates bounded JSON responses. Loopback HTTP intake and webhook forwarding reuse direct local sockets in a bounded pool even when Node has an HTTP proxy configured. Failures surface as `OperationsIntakeClientError` with a fixed `code`, a `status` when an HTTP status is available, and a `retryable` flag for transport deadlines, connection failures, or temporary HTTP errors. Each call makes one request. [Local connection measurements](operations-performance.md#loopback-connection-reuse)

| Example code | Response |
| --- | --- |
| `REQUEST_CONFLICT` | Use the originally accepted content for that request ID, or create a new ID for new work. |
| `INTAKE_CONTRACT_MISMATCH` | Match the route’s declared payload fields and types. |
| `ROUTE_DRAINING` or `ROUTE_RETIRED` | Stop submitting new work to that route. Existing jobs can still be checked with their configured credential. |
| `JOB_NOT_FOUND` | Check the saved UUID and the route associated with the credential. |
| `DEADLINE_EXCEEDED`, `NETWORK_ERROR`, or `SERVICE_UNAVAILABLE` | Retry with the same request ID, subject, and payload if you need to recover a submission acknowledgement. |

An intake acknowledgement records acceptance by the customer queue. A job may stay held while an operator verifies the supplier and decides whether to release it. When a status is `uncertain`, keep the existing job ID for reconciliation. [Intake status semantics](operations-intake-status.md)

If intake times out before returning a job ID, use `await intake.statusByRequestId(originalRequestId)` to check the same route without sending the original payload again. It returns the job ID and current status when the request was recorded. If recovery still calls for retrying the POST, keep the original request ID, subject, and payload. Use the new lookup with a server release that supports it.

## Discover the route contract

Call `await intake.contract()` to read `{ contract, contractDigest, maxPayloadBytes, maxRequestBytes }` before mapping source data to the buyer's route. A configured contract includes sorted field names, required flags, types, and byte limits for strings. Without a buyer-declared contract, both `contract` and `contractDigest` are `null`. Global byte limits still apply. The client verifies the normalized schema and its digest before returning it. `contract()` accepts the same optional cancellation signal as `status()`. [Route contract format](operations-intake-contracts.md)

Call `await intake.binding()` when configuration also needs to confirm the expected route ID and whether the route accepts new jobs. It returns the same contract fields plus `routeId`, `lifecycle`, and `paused`. An active, paused route still accepts intake and holds the jobs for buyer release. Draining and retired routes allow the binding check while the intake token stays configured. Existing `contract()` integrations retain the same response shape. To use `binding()`, update both the Operations server and the SDK.

### Check a connector preset before going live

From a built source checkout, give the checker the source’s private `DALEEL_OPERATIONS_URL` and route-bound `DALEEL_INTAKE_TOKEN`. Use the same private environment as the connector and pass the intended route ID from the buyer’s operator console. The checker compares the authenticated route and its data scope without queueing work.

```sh
node --env-file=.daleel-private/jira.env scripts/check-intake-profile.mjs --route jira-support --profile jira
npm run operations:check-source -- --help
```

`covered` means the active route matches the expected ID and its contract accepts the selected preset. `unrestricted` means the expected active route accepts any JSON within its request limit. `partial` lists missing fields, narrower byte limits, different types, or required values the preset can omit. `route_mismatch`, `inactive`, and `partial` exit with code `2`. Configuration and connectivity failures exit with code `1`. A signed sandbox delivery still verifies the source signature, event selection, and exact queue destination.

## Run the Node example

Start the local Operations fixture on port 4410. Pause the Support triage route using the operator console or operator API, then run the upstream example in a separate terminal.

```powershell
npm run build
npm run operations -- --port 4410
```

```powershell
$env:DALEEL_INTAKE_TOKEN = 'daleel-operations-fixture-intake'
node examples/operations/intake-client.mjs --job-file examples/operations/ticket.example.json --wait-seconds 120
```

The example prints the job ID and each new status with its Operations timestamp. While it polls, resume the route and explicitly release the selected job. The output shows `held` followed by `delivered` after the supplier reports completion. Use a fresh request ID in your job file for each new rehearsal.

If the polling window ends before an operator decision, rerun with `--job-id <UUID>` to check the stored job without resubmitting. If the first POST times out before giving you an ID, rerun with the same job file to recover the existing intake acknowledgement.
