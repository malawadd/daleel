# Named Operations operators

Daleel can assign a separate bearer credential and role to each person operating one customer deployment. Named actions that record audit events use `operator:<id>` as the actor. Intake tokens remain bound to their configured route.

## Configure operators

Set `DALEEL_OPERATIONS_OPERATORS_FILE` to a private JSON file readable by the Operations process. Provide one to 100 entries. Replace each token placeholder with a unique, URL-safe secret generated from at least 32 random bytes. IDs are stable, lowercase, and up to 64 characters. Use letters, numbers, dots, underscores, or hyphens, beginning with a letter or number.

```json
[
  { "id": "ops-admin", "token": "REPLACE_WITH_ADMIN_SECRET", "role": "admin" },
  { "id": "jordan-review", "token": "REPLACE_WITH_REVIEWER_SECRET", "role": "reviewer" },
  { "id": "sam-release", "token": "REPLACE_WITH_DISPATCHER_SECRET", "role": "dispatcher" },
  { "id": "casey-audit", "token": "REPLACE_WITH_OBSERVER_SECRET", "role": "observer" }
]
```

Set either `DALEEL_OPERATIONS_OPERATORS_FILE` or `DALEEL_OPERATIONS_TOKEN` in the Operations service environment. The shared-token option continues to provide admin access and retains the `operator` audit actor. The credential file is loaded at startup. Restart Operations after rotating a token or changing a role. Keep the operator's ID across routine token rotation so their events can be traced. Keep the operator file, environment secrets, and intake file out of source control. Back up these credentials separately from the [Operations database bundle](operations-recovery.md).

The service listens on loopback. Keep operator credentials server-side when using the SvelteKit console. Its bridge uses the bearer configured for that server process, so actions through a single bridge share that credential’s role and audit identity. Use distinct named tokens for independent callers of the Operations API.

## Permissions

Every named operator can read the deployment’s snapshot, queue, audit pages, signed handover evidence, and their own operator information.

| Role | Actions |
| --- | --- |
| `admin` | All supported actions, including supplier connection, resuming a paused route, starting a drain, and retirement. Admins can advance the simulated handover in the local fixture. |
| `reviewer` | Read current finalized authority and approve the reviewed supplier binding. |
| `dispatcher` | Queue or release work, reconcile supplier receipts, resolve jobs, and pause a route. An admin resumes a paused route. |
| `observer` | Read only. |

Use `GET /v1/operations/operator` with the current bearer token to read its `id`, `role`, and `allowedActions`. The response contains no tokens or other operators. Permissions have the same names as action types, except that `pause` authorizes `{"type":"pause","paused":true}` and `resume` authorizes `{"type":"pause","paused":false}`. An authenticated caller with an insufficient role receives HTTP `403` with `OPERATOR_FORBIDDEN`.

Route intake credentials can submit jobs through `POST /v1/operations/intake` only. They cannot authenticate operator endpoints. Each intake credential must differ from every operator credential. [Operations intake configuration](operations.md)
