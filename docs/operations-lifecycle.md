# Supplier route lifecycle

Use the route lifecycle to finish an agreement with a supplier without losing receipts or admitting work during the exit.

| Route state | New jobs | Existing jobs | Authority and credentials |
| --- | --- | --- | --- |
| Active | Accepted through the assigned intake credential. | Review, release, or close as usual. | Normal finalized authority and supplier proof. |
| Draining | Rejected with HTTP `410` and `ROUTE_DRAINING`. | Review, explicitly release, close, or reconcile using the existing controls. | The original supplier connection and pause controls still apply. |
| Retired | Rejected with HTTP `410` and `ROUTE_RETIRED`. | Delivered and closed records, receipts, audit history, and handover evidence remain readable. | Daleel clears the stored supplier credential and stops checking the route’s authority. |

A pause is independent of lifecycle. Pausing an active route still accepts intake while blocking release. Draining stops new intake. Draining does not authorize any existing job for release.

## Drain and retire a route

1. Begin draining the route with an operator reason. Update the upstream source so it stops submitting new work to that route.
2. Review the queue. Release approved work only while the correct supplier is authorized. Close work that should stay with the customer. Reconcile work marked uncertain before closing it or recording a receipt.
3. Retire the route once every job is delivered or closed. Daleel checks the queue and records retirement together. It returns HTTP `409` and `ROUTE_HAS_OPEN_JOBS` while any job is queued, held, dispatching, or uncertain.

Each transition records the operator reason. Retiring a route reserves its identifier for audit and intake deduplication. Use a fresh route ID and a new intake credential for a replacement supplier. Jobs stay on the route where they were first queued. Deduplication applies within a route, so review outstanding jobs before sending equivalent work to the replacement.

Revoke the retired token with the supplier. Local retirement prevents Daleel from using its stored copy. Supplier-side validity and previously created backups follow their own retention and credential policies.

## API

The operator endpoint `POST /v1/operations/action` accepts these JSON bodies. Include the operator token, and use your deployment’s route ID.

```json
{
  "type": "drain-route",
  "routeId": "support-triage",
  "note": "Supplier agreement is ending"
}
```

```json
{
  "type": "retire-route",
  "routeId": "support-triage",
  "note": "All work and receipts accounted for"
}
```

The snapshot includes `lifecycle` on each route. Existing database rows start as active after upgrade. An identical intake retry with the route’s bound token keeps returning `200`, the original job ID, and its current status. Reusing a previously accepted request ID with different content continues to return `409` and `REQUEST_CONFLICT`. Repeating an already applied lifecycle action leaves its original audit record intact.

Read a retired route through the existing snapshot, queue, audit, and evidence endpoints. Signed handover evidence remains available for routes with an approved handover. See [Operations](operations.md) for endpoint authentication and [Operations recovery](operations-recovery.md) for backups.
