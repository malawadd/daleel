# Reviewed intake payloads

When connecting a supplier, the customer’s administrator can declare which fields the route accepts. Add an optional `intakeContract` to the `connect` action alongside `policy` and `supplierToken`. Put the contract outside the supplier’s policy. Daleel verifies the supplier’s existing runtime proof during connection and stores the customer’s contract with the route.

A contract declares between 1 and 64 named fields. Each field specifies `string`, `number`, or `boolean` and whether it is required. String fields default to a maximum of 256 UTF-8 bytes. Set `maxBytes` between 1 and 1024 to choose a different limit for a string. Numeric values must be finite. The payload must be a single object with every required field and only the declared fields. The declared scope governs payload shape and size. The upstream request ID and the operator-visible subject keep their existing behavior.

## Discover the configured contract

Send `GET /v1/operations/intake/contract` with the same route-bound intake bearer used for POST intake. The response contains `contract`, `contractDigest`, `maxPayloadBytes` of 65,536, and `maxRequestBytes` of 73,728. The limits count UTF-8 bytes in the serialized JSON payload value and the entire request body, respectively. The response excludes route IDs, credentials, and job records.

Both contract fields are `null` when the buyer left the route uncontracted. The bearer still provides discovery while a route drains or after it retires. If the configured route does not exist, Operations returns `404 ROUTE_NOT_FOUND`. The endpoint accepts no query string. [OpenAPI contract](operations-intake.openapi.json) · [TypeScript client](operations-intake-client.md#discover-the-route-contract)

## Zendesk metadata example

Use this value for `intakeContract` when connecting a route that accepts metadata projected by the [Zendesk adapter](zendesk.md). The trigger format provides the two required fields. Native events can also carry the optional metadata.

```json
{
  "version": 1,
  "fields": [
    { "name": "ticketId", "type": "string", "required": true, "maxBytes": 20 },
    { "name": "eventType", "type": "string", "required": true, "maxBytes": 64 },
    { "name": "eventId", "type": "string", "required": false, "maxBytes": 96 },
    { "name": "eventTime", "type": "string", "required": false, "maxBytes": 40 },
    { "name": "status", "type": "string", "required": false, "maxBytes": 8 },
    { "name": "priority", "type": "string", "required": false, "maxBytes": 8 }
  ]
}
```

For example, this projected payload is accepted.

```json
{
  "ticketId": "5158",
  "eventType": "zen:event-type:ticket.created"
}
```

Adding a ticket `description` fails validation. The direct intake API returns HTTP `422` and `INTAKE_CONTRACT_MISMATCH` without returning any rejected values. Daleel validates the serialized payload before sealing it and creating a queue record. An exact retry of a previously accepted job keeps its original acknowledgement. A changed payload for the same request ID still returns `409`. New jobs submitted to draining and retired routes return `410`.

## Review and change scope

The operator snapshot exposes the normalized contract and its `intakeContractDigest`. Daleel sorts fields by name, expands default string limits, and hashes the resulting JSON as UTF-8 with SHA-256. Successor reviews and approval audit events identify the same immutable scope. Inspect the declared fields and digest when reviewing the next owner and runtime key.

Create a new route ID and intake binding to change the contract. Existing jobs stay on the original route and keep their existing authorization requirements. Routes created without a contract retain the original arbitrary JSON intake behavior. [Supplier route lifecycle](operations-lifecycle.md)
