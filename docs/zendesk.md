# Zendesk ticket intake

The webhook connector listens for Zendesk Ticket Created events and queues one metadata job per event on a configured Daleel Operations route. The customer keeps the queue during a supplier handover. An operator can release a selected ticket after reviewing the successor. The connector uses a route intake credential and does not need a Zendesk API token.

The webhook receives the signed native event, which can contain ticket text and requester information. It verifies the signature in memory and forwards only the ticket ID, event ID, event type, event time, and recognized status and priority. The queue label is `Zendesk ticket #5158`. The connector does not persist the raw event or forward its description, subject, requester, attachments, or tags. A supplier can use the projected metadata for tasks such as priority or status routing. Keep ticket detail and its access policy in Zendesk. [Zendesk Ticket Created payload](https://developer.zendesk.com/api-reference/webhooks/event-types/ticket-events/#ticket-created)

## Check the complete workflow locally

```powershell
npm run build
node --test test/zendesk-connector.test.mjs
```

The test signs a native-shaped synthetic ticket, sends it through the real webhook and Operations intake, and observes the job in the queue. It advances the supplier fixture, confirms the job is held, restarts the connector, and retries the event. It then approves the successor and confirms that releasing the job produces exactly one supplier receipt. It uses a local simulated ledger and real supplier proofs. No Zendesk account is needed for this check.

## Connect a Zendesk sandbox

1. Start [Daleel Operations](operations.md) and connect an enrolled supplier on the route for Zendesk tickets. Assign a dedicated intake token to the route using `DALEEL_OPERATIONS_INTAKE_FILE`.
2. Point a new Zendesk webhook at `https://your-host.example/webhooks/zendesk/ticket-created`. Select **Zendesk events** and **Ticket created** if the subscription is available in your account. The webhook should use `POST` and JSON. Start with a sandbox that contains synthetic tickets because this subscription can receive every matching event. [Zendesk webhook setup](https://support.zendesk.com/hc/en-us/articles/4408839108378-Creating-webhooks-to-interact-with-third-party-systems)
3. Reveal the webhook's signing secret in Admin Center and copy it verbatim to your secret store. Set the numeric account ID for that sandbox and the route intake token. Use the setup table to configure the process and start it. [Zendesk signature verification and secret retrieval](https://developer.zendesk.com/documentation/webhooks/verifying/)
4. Create a new sandbox ticket and check Zendesk webhook activity for a `202` response. Find the ticket in the Operations queue. Retry the same event and check that the response is `200` and the queue still has one row for the event. [Zendesk webhook monitoring and retry behavior](https://developer.zendesk.com/documentation/webhooks/creating-and-monitoring-webhooks/)

Zendesk publishes a native `zen:event-type:ticket.created` payload and also describes a separate trigger/automation setup for ticket activity. Confirm native subscription availability in the pilot account. The webhook expects the native event envelope. The documented trigger mode uses a custom request body and requires its own adapter. [Zendesk event types](https://developer.zendesk.com/api-reference/webhooks/event-types/webhook-event-types/) · [Zendesk webhook connection methods](https://developer.zendesk.com/documentation/webhooks/creating-and-monitoring-webhooks/#connection-methods)

```powershell
node --env-file=.daleel-private/zendesk.env scripts/zendesk-webhook.mjs
```

| Environment variable | Value |
| --- | --- |
| `DALEEL_ZENDESK_ACCOUNT_ID` | Required. Numeric Zendesk account ID for the signed event's `account_id`. |
| `DALEEL_ZENDESK_SIGNING_SECRET` | Required. The secret of the specific Zendesk webhook, copied as shown. |
| `DALEEL_INTAKE_TOKEN` | Required. The dedicated token bound to the route. The local fixture uses `daleel-operations-fixture-intake`. |
| `DALEEL_OPERATIONS_URL` | Optional. Literal loopback HTTP origin, default `http://127.0.0.1:4410`. |
| `DALEEL_ZENDESK_HOST` | Optional. Listener address, default `127.0.0.1`. A non-loopback listener requires TLS. |
| `DALEEL_ZENDESK_PORT` | Optional. Listener port, default `4412`. |
| `DALEEL_ZENDESK_TLS_CERT`, `DALEEL_ZENDESK_TLS_KEY` | Optional pair. PEM certificate chain and private key files for direct TLS. |

To terminate TLS at a reverse proxy, keep the connector on loopback and expose only the webhook route. Preserve the two Zendesk signature headers and the original raw request bytes. Disable request-body logging at the public ingress. Keep the SvelteKit operator console and Operations port private. Use a synchronized system clock to verify Zendesk signatures within the five-minute acceptance window.

## Delivery semantics

The connector verifies HMAC-SHA256 over the original timestamp and raw HTTP body, then checks the account ID in the signed body. It accepts uncompressed UTF-8 JSON up to 256 KiB. A repeated event uses the same `zendesk:<account-id>:<event-id>` key across restarts. An Operations acknowledgement confirms that the metadata is in Daleel’s queue. Supplier delivery requires a separate gated release and produces its own receipt.

| HTTP status | Meaning |
| --- | --- |
| `202` | The event's metadata is durably queued in Operations. |
| `200` | Operations already has the same event metadata. |
| `400`, `403`, `413`, `415` | Invalid event, failed verification, oversized body, or unsupported encoding. |
| `422` | The same event key was already used for different projected metadata. Check the webhook activity and the Operations queue. |
| `503` with `Retry-After: 5` | The Operations intake did not acknowledge the job. Zendesk can retry this response. |

Zendesk documents possible duplicate and missing webhook deliveries. Use its invocation log during the pilot and reconcile failed or missing intake against the source. A successful webhook acknowledgement does not update the Zendesk ticket. [Zendesk retry and circuit-breaker behavior](https://developer.zendesk.com/documentation/webhooks/creating-and-monitoring-webhooks/#webhook-retry-logic)
