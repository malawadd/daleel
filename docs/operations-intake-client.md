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

The client follows the configured origin only, rejects redirects, and validates bounded JSON responses. Loopback HTTP intake and the signed helpdesk adapters use direct local connections even when the Node process has an HTTP proxy configured. Failures surface as `OperationsIntakeClientError` with a fixed `code`, a `status` when an HTTP status is available, and a `retryable` flag for transport deadlines, connection failures, or temporary HTTP errors. Error messages come from the client. It makes one request per call.

| Example code | Response |
| --- | --- |
| `REQUEST_CONFLICT` | Use the originally accepted content for that request ID, or create a new ID for new work. |
| `INTAKE_CONTRACT_MISMATCH` | Match the route’s declared payload fields and types. |
| `ROUTE_DRAINING` or `ROUTE_RETIRED` | Stop submitting new work to that route. Existing jobs can still be checked with their configured credential. |
| `JOB_NOT_FOUND` | Check the saved UUID and the route associated with the credential. |
| `DEADLINE_EXCEEDED`, `NETWORK_ERROR`, or `SERVICE_UNAVAILABLE` | Retry with the same request ID, subject, and payload if you need to recover a submission acknowledgement. |

An intake acknowledgement records acceptance by the customer queue. A job may stay held while an operator verifies the supplier and decides whether to release it. When a status is `uncertain`, keep the existing job ID for reconciliation. [Intake status semantics](operations-intake-status.md)

## Discover the route contract

Call `await intake.contract()` to read `{ contract, contractDigest, maxPayloadBytes, maxRequestBytes }` before mapping source data to the buyer's route. A configured contract includes sorted field names, required flags, types, and byte limits for strings. Without a buyer-declared contract, both `contract` and `contractDigest` are `null`. Global byte limits still apply. The client verifies the normalized schema and its digest before returning it. `contract()` accepts the same optional cancellation signal as `status()`. [Route contract format](operations-intake-contracts.md)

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
