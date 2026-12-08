# Check a job from its source system

Save the Daleel job ID returned by `POST /v1/operations/intake`. The source can check that job with the same bearer token and `GET /v1/operations/intake/status?jobId=<UUID>`. Daleel determines the route from the token.

```powershell
$intakeHeaders = @{ Authorization = "Bearer $env:DALEEL_INTAKE_TOKEN" }
$accepted = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4410/v1/operations/intake' -Headers $intakeHeaders -ContentType 'application/json' -InFile examples/operations/ticket.example.json
Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:4410/v1/operations/intake/status?jobId=$($accepted.id)" -Headers $intakeHeaders
```

A successful response contains the ID, the current state, and the last update time in Unix milliseconds.

```json
{
  "id": "38fa1b65-27c0-4c5c-9dfd-a8ddb70891eb",
  "status": "held",
  "updatedAt": 1796723100000
}
```

| State | Meaning |
| --- | --- |
| `queued` | The customer has the job and can review it for release. |
| `held` | Authority or a local release control is holding the job. |
| `dispatching` | Daleel is processing an explicit release attempt. |
| `uncertain` | The operator needs to reconcile the supplier outcome. |
| `delivered` | Daleel has recorded delivery. |
| `closed` | The customer has closed the job. |

Supply exactly one `jobId` UUID or an exact source `requestId`. If the enqueue response was lost, look up the original request ID without sending the payload again. The response includes that request ID alongside the job UUID, status, and update time.

```powershell
$requestId = [Uri]::EscapeDataString('support:ticket-5158')
Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:4410/v1/operations/intake/status?requestId=$requestId" -Headers $intakeHeaders
```

An unknown or out-of-scope ID returns `404 JOB_NOT_FOUND`. A lookup can also return `404` while the original request is still waiting to commit. If you retry submission, reuse the same request ID, subject, and payload so Daleel retains one job. An absent or invalid bearer returns `401`. Malformed or additional parameters return `400`.

If a route drains or retires, its configured intake credential continues to acknowledge identical retries and read status for jobs on that route. New submissions return `410`. Remove the intake binding and restart Operations when the source no longer needs access.

For custom SDK integrations, `DaleelOperations.intakeStatus(routeId, jobId)` and `intakeStatusByRequestId(routeId, requestId)` return the same metadata or `undefined` for an unmatched job. Pass the route from the caller’s authenticated intake binding.
