# Intercom ticket intake

The connector queues ticket creation metadata for one Intercom app, one dedicated ticket type, and one Daleel Operations route. It processes Intercom’s `ticket.created` notification and selects `data.item.id` as the stable ticket ID. The supplier receives only `ticketId` and `eventType`. Ticket text, contacts, attributes, notes, assignee IDs, and the raw notification stay out of the Operations queue. [Intercom webhook example](https://developers.intercom.com/docs/webhooks) · [Intercom v2.14 webhook topics](https://developers.intercom.com/docs/references/2.14/webhooks/webhook-models)

Intercom labels ticket types by their stable string ID in `data.item.ticket_type.id`. The connector acknowledges tickets of a different type without creating a job. Choose a ticket type dedicated to the work the buyer intends to send to this supplier. [Intercom v2.14 ticket types](https://developers.intercom.com/docs/references/2.14/rest-api/api.intercom.io/ticket-types/listtickettypes)

## Verify locally

```powershell
npm run build
node --test test/intercom-connector.test.mjs
```

The tests sign synthetic Intercom notifications and send them through real local intake. They verify that retries create one job, the buyer’s pause holds delivery, finalized fixture transfer and review gate release, and one supplier receipt follows explicit release. This rehearsal uses a simulated ledger and real local supplier proofs. A live Intercom workspace has yet to complete the webhook delivery and setup-ping checks.

## Connect a sandbox

1. Start [Daleel Operations](operations.md), connect an enrolled supplier, and assign a dedicated route intake token. Use a sandbox app and one synthetic ticket type for the first check.
2. In your Intercom app’s Developer Hub, give the app permission to read tickets and subscribe only to **Ticket created**. Point the webhook at `https://your-host.example/webhooks/intercom/ticket-created`. Intercom may send a setup ping, which Daleel acknowledges after verifying the signature and app. [Intercom webhook setup](https://developers.intercom.com/docs/webhooks) · [Intercom setup-ping example](https://developers.intercom.com/docs/guides/tickets/build-a-ticketing-app)
3. Store the Intercom app client secret, notification app ID, dedicated ticket type ID, and Daleel intake token in a private environment file. Start the connector and create a synthetic ticket of the chosen type. Confirm a `202` on the first delivery and one job in Operations.
4. Create a ticket of a different type and confirm the connector acknowledges it without a new job. Verify a retry is acknowledged and the first ticket keeps its existing queue item. Use the operator console to confirm a pause holds delivery before enabling a real workflow.

```powershell
node --env-file=.daleel-private/intercom.env scripts/intercom-webhook.mjs
```

| Environment variable | Value |
| --- | --- |
| `DALEEL_INTERCOM_CLIENT_SECRET` | Required. Client secret for the app whose webhook is subscribed. |
| `DALEEL_INTERCOM_APP_ID` | Required. Match the notification’s `app_id`. |
| `DALEEL_INTERCOM_TICKET_TYPE_ID` | Required. Match the dedicated `data.item.ticket_type.id`. |
| `DALEEL_INTAKE_TOKEN` | Required. Dedicated token assigned to the Daleel route. |
| `DALEEL_OPERATIONS_URL` | Optional. Literal loopback HTTP origin, default `http://127.0.0.1:4410`. |
| `DALEEL_INTERCOM_HOST` | Optional. Listener address, default `127.0.0.1`. A non-loopback listener requires TLS. |
| `DALEEL_INTERCOM_PORT` | Optional. Listener port, default `4413`. |
| `DALEEL_INTERCOM_TLS_CERT` and `DALEEL_INTERCOM_TLS_KEY` | Optional pair. PEM certificate chain and private key files for direct TLS. |

With a reverse proxy, keep the connector on loopback and expose only its HTTPS webhook endpoint. Forward the original request bytes and `X-Hub-Signature` header and disable request-body logging at the proxy. Keep Operations and the operator console private.

## Intake contract and acknowledgements

An optional [route intake contract](operations-intake-contracts.md) can declare the exact projected payload.

```json
{
  "version": 1,
  "fields": [
    { "name": "ticketId", "type": "string", "required": true, "maxBytes": 96 },
    { "name": "eventType", "type": "string", "required": true, "maxBytes": 32 }
  ]
}
```

The connector verifies the Intercom-specific HMAC-SHA1 signature over the raw body before parsing. It accepts up to 512 KiB of uncompressed UTF-8 JSON. Within the configured app and topic, it accepts ticket notifications up to 24 hours old and allows five minutes of forward clock skew. It derives the stable request key from the signed app and notification IDs, so a retry keeps its original queue record. The app client secret is used for signature verification and the Daleel token is used for intake. An Intercom API bearer is unnecessary. [Intercom v2.14 signed notifications](https://developers.intercom.com/docs/references/2.14/webhooks/webhook-models#signed-notifications)

For uploads within 64 KiB over the limit, the connector discards the upload within its request deadline before returning `413`. For larger uploads, it can close the connection while the sender is still uploading. Oversized events never reach the queue.

| HTTP status | Meaning |
| --- | --- |
| `202` | New ticket metadata was durably queued. |
| `200` | Duplicate intake, setup ping, or different configured ticket type. |
| `400`, `403`, `413`, `415` | Invalid notification, rejected verification, oversized body, or unsupported encoding. |
| `422` | The event ID conflicts with existing metadata or the route rejects the projected data scope. |
| `503` | The local Operations service did not acknowledge intake. |
| `410` | The Daleel route is draining or retired. Intercom disables the webhook subscription after this response. |

Intercom expects a response within five seconds and retries errors within its documented delivery limits. Use the webhook activity log to verify failed or missing events. The intake acknowledgement means the customer has queued the work. Operators still control release and verify the supplier receipt. [Intercom v2.14 delivery behavior](https://developers.intercom.com/docs/references/2.14/webhooks/webhook-models#handling-webhook-notifications)
