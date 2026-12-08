# Zendesk ticket intake

The webhook connector queues ticket creation metadata on a configured Daleel Operations route. The customer keeps the queue during a supplier handover. An operator can release a selected ticket after reviewing the successor. The connector uses a route intake credential and does not need a Zendesk API token.

The connector’s native webhook can receive ticket text, requester information, and attachment records. It verifies the raw event in memory and forwards only the ticket ID, event ID, event type, event time, and recognized status and priority to Operations. The trigger template sends only its schema and the ticket and account IDs. Trigger mode queues the ticket ID and a constant event type. Both use a queue label such as `Zendesk ticket #5158`. [Zendesk Ticket Created payload](https://developer.zendesk.com/api-reference/webhooks/event-types/ticket-events/#ticket-created)

## Check the complete workflow locally

```powershell
npm run build
node --test test/zendesk-connector.test.mjs
```

The tests sign synthetic tickets in both formats and send them through the webhook and Operations intake. They advance the supplier fixture, confirm the job is held, restart the connector, and replay the same ticket with a fresh signature a day later. They then approve the successor and confirm that releasing the job produces exactly one supplier receipt. These checks use a simulated ledger and real supplier proofs. A Zendesk sandbox has yet to complete the same flow.

## Connect a Zendesk sandbox

1. Start [Daleel Operations](operations.md) and connect an enrolled supplier on the route for Zendesk tickets. Assign a dedicated intake token to the route using `DALEEL_OPERATIONS_INTAKE_FILE`.
2. Configure one connection method for the ticket source. Both listeners accept JSON over `POST` and use the signing secret from their specific Zendesk webhook. [Zendesk webhook setup](https://support.zendesk.com/hc/en-us/articles/4408839108378-Creating-webhooks-to-interact-with-third-party-systems)
3. Reveal the webhook's signing secret in Admin Center and copy it verbatim to your secret store. Set the sandbox’s numeric account ID and the route intake token. Use the setup table to configure the process and start it. [Zendesk signature verification and secret retrieval](https://developer.zendesk.com/documentation/webhooks/verifying/)
4. Start with an empty, dedicated test route and one synthetic sandbox ticket. Check Zendesk webhook activity for a `202` response and confirm that one job appears in Operations. If Zendesk retries the same delivery, check for `200` and confirm that the queue still has one job. Release the test job only after reviewing the connected sandbox supplier, then confirm its receipt. [Zendesk webhook monitoring and retry behavior](https://developer.zendesk.com/documentation/webhooks/creating-and-monitoring-webhooks/)

### Native Ticket Created subscription

Use `DALEEL_ZENDESK_MODE=native`. In Zendesk, select **Zendesk events** and **Ticket created**. Use `https://your-host.example/webhooks/zendesk/ticket-created` as the endpoint. This subscription can receive every matching event in the sandbox. [Zendesk event types](https://developer.zendesk.com/api-reference/webhooks/event-types/webhook-event-types/)

### Ticket trigger

Use `DALEEL_ZENDESK_MODE=trigger` when your account lacks the native Ticket Created subscription or you need trigger-based ticket selection. In Zendesk, choose **Trigger or automation** as the connection method and use `https://your-host.example/webhooks/zendesk/trigger/ticket-created` as the endpoint. Create a ticket trigger with the **Ticket** **Is** **Created** condition and the **Notify active webhook** action. Add a sandbox condition for an initial test if needed. [Zendesk webhook connection methods](https://support.zendesk.com/hc/en-us/articles/4408839108378-Creating-webhooks-to-interact-with-third-party-systems) · [Zendesk ticket triggers](https://support.zendesk.com/hc/en-us/articles/4408887011226)

Set the webhook action’s JSON body to the following shape. Replace `1234` with the sandbox account ID. Keep the placeholder and both IDs quoted. Zendesk populates the ticket ID when it runs the trigger. [Zendesk placeholder reference](https://support.zendesk.com/hc/en-us/articles/4408885810330)

```json
{
  "schema": "daleel.zendesk.ticket-created.v1",
  "accountId": "1234",
  "ticketId": "{{ticket.id}}"
}
```

Use one connection method per upstream ticket source. Native and trigger mode have separate delivery keys, so enabling both for the same tickets can create two jobs.

```powershell
node --env-file=.daleel-private/zendesk.env scripts/zendesk-webhook.mjs
```

| Environment variable | Value |
| --- | --- |
| `DALEEL_ZENDESK_MODE` | Optional. `native` by default. Use `trigger` for a Zendesk ticket trigger. |
| `DALEEL_ZENDESK_ACCOUNT_ID` | Required. Numeric Zendesk account ID matched to the signed body’s `account_id` in native mode or the trigger’s `accountId` string. |
| `DALEEL_ZENDESK_SIGNING_SECRET` | Required. The secret of the specific Zendesk webhook, copied as shown. |
| `DALEEL_INTAKE_TOKEN` | Required. The dedicated token bound to the route. The local fixture uses `daleel-operations-fixture-intake`. |
| `DALEEL_OPERATIONS_URL` | Optional. Literal loopback HTTP origin, default `http://127.0.0.1:4410`. |
| `DALEEL_ZENDESK_HOST` | Optional. Listener address, default `127.0.0.1`. A non-loopback listener requires TLS. |
| `DALEEL_ZENDESK_PORT` | Optional. Listener port, default `4412`. |
| `DALEEL_ZENDESK_TLS_CERT`, `DALEEL_ZENDESK_TLS_KEY` | Optional pair. PEM certificate chain and private key files for direct TLS. |

To terminate TLS at a reverse proxy, keep the connector on loopback and expose only the webhook route. Preserve the two Zendesk signature headers and the original raw request bytes. Disable request-body logging at the public ingress. Keep the SvelteKit operator console and Operations port private. Use a synchronized system clock to verify Zendesk signatures within the five-minute acceptance window.

## Delivery semantics

The connector verifies HMAC-SHA256 over the original timestamp and raw HTTP body, then checks the account ID in the signed body. It accepts uncompressed UTF-8 JSON up to 256 KiB. Native events use the stable key `zendesk:<account-id>:<event-id>`. Trigger deliveries use `zendesk-trigger:<account-id>:<ticket-id>` for one creation job per ticket. A fresh signature does not change the queued trigger metadata. An Operations acknowledgement confirms that the metadata is in Daleel’s queue. Supplier delivery requires a separate gated release and produces its own receipt.

For uploads within 64 KiB over the limit, the connector discards the upload within its request deadline before returning `413`. For larger uploads, it can close the connection while the sender is still uploading. Oversized events never reach the queue.

| HTTP status | Meaning |
| --- | --- |
| `202` | The event's metadata is durably queued in Operations. |
| `200` | Operations already has the same event metadata. |
| `400`, `403`, `413`, `415` | Invalid event, failed verification, oversized body, or unsupported encoding. |
| `422` | The same event key was already used for different projected metadata. Check the webhook activity and the Operations queue. |
| `422` with `TICKET_OUTSIDE_DATA_SCOPE` | The projected metadata did not meet the buyer's route contract. Compare it with the [Zendesk contract example](operations-intake-contracts.md). |
| `410` | The Daleel supplier route is draining or retired. Change the upstream rule before sending new events to a replacement route. |
| `503` with `Retry-After: 5` | The Operations intake did not acknowledge the job. Zendesk can retry this response. |

Zendesk documents possible duplicate and missing webhook deliveries. Use its invocation log during the pilot and reconcile failed or missing intake against the source. A successful webhook acknowledgement does not update the Zendesk ticket. [Zendesk retry and circuit-breaker behavior](https://developer.zendesk.com/documentation/webhooks/creating-and-monitoring-webhooks/#webhook-retry-logic)
