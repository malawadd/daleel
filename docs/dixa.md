# Dixa tag intake

Daleel accepts one Dixa webhook subscription, one organization, and one deliberate conversation tag per connector. A matching signed `CONVERSATION_TAG_ADDED` event queues a job with the conversation UUID and event type. An optional queue UUID further restricts which conversations qualify. The buyer controls the tag and can keep the conversation in Dixa for manual work. Conversation text, requester and assignee details, organization and queue names, tags, and the raw webhook stay out of the Operations queue. [Dixa webhook payloads](https://docs.dixa.io/docs/webhooks/webhooks-payloads)

## Verify locally

```powershell
npm run build
node --test test/dixa-connector.test.mjs
```

The local fixture signs synthetic payloads, queues work through Operations, restarts the connector and database, and verifies that a retry returns the same job. It closes one held job after manual handling and delivers another only after the buyer reviews the simulated successor. The fixture uses local supplier proofs. Live Dixa account setup and delivery still need a sandbox run.

A separate rehearsal signed a local Dixa notification and delivered its two metadata fields through the standalone HTTPS supplier for Concordium Testnet agent 2045. The wrong tag produced no job. The matching event stayed held until buyer release. The Python worker committed once, and the supplier recovered its discarded acknowledgement with one read-only lookup. The buyer verified the archived receipt and confirmed that the source retry reused its job. [Signed Testnet receipt and local rehearsal observations](operations-dixa-worker-evidence.json)

```sh
node scripts/operations-worker-verify.mjs docs/operations-dixa-worker-evidence.json
```

## Connect a buyer sandbox

1. Start [Daleel Operations](operations.md), connect a test supplier, and create a dedicated route intake token.
2. In the Dixa administrator console, create an outbound webhook subscribed only to **Conversation tag added**. Point it at `https://your-host.example/webhooks/dixa/tag-added`. If the work has a dedicated queue, add that filter in Dixa. Choose a dedicated tag that an operator or buyer-controlled workflow applies only to work intended for this supplier. [Dixa outbound webhook setup](https://docs.dixa.io/docs/webhooks/webhooks-setup)
3. Save the webhook and record its hex-encoded verification secret and subscription UUID. Set the Dixa organization UUID and the exact tag spelling. If you also set a queue UUID, check that an actual sample delivery supplies `data.conversation.queue.id` for this event. Dixa documents that field as optional, so a missing queue on a queue-scoped connector is acknowledged without creating a job. [Dixa signing and subscription header](https://docs.dixa.io/docs/webhooks/webhooks-security) · [Dixa queue payload](https://docs.dixa.io/docs/webhooks/webhooks-payloads)
4. Start the connector. Apply a different tag to a synthetic conversation and confirm no job appears. Apply the dedicated tag and check for a `200` acknowledgement and a single job. Keep the original conversation in Dixa so an operator can handle it directly if the supplier route is held. A Daleel acknowledgement confirms intake. Supplier delivery follows a separate operator release and produces its own receipt.

```powershell
node --env-file=.daleel-private/dixa.env scripts/dixa-webhook.mjs
```

| Environment variable | Value |
| --- | --- |
| `DALEEL_DIXA_SIGNING_SECRET` | Required. Hex-encoded secret from this Dixa webhook. |
| `DALEEL_DIXA_SUBSCRIPTION_ID` | Required. UUID from `X-DIXA-SUBSCRIPTION-ID` for this subscription. |
| `DALEEL_DIXA_ORGANIZATION_ID` | Required. UUID from the signed event’s `organization.id`. |
| `DALEEL_DIXA_TAG` | Required. Exact, case-sensitive dedicated tag, up to 96 UTF-8 bytes. |
| `DALEEL_DIXA_QUEUE_ID` | Optional. UUID to match against the conversation’s queue. |
| `DALEEL_INTAKE_TOKEN` | Required. Bearer assigned to the selected Daleel route. |
| `DALEEL_OPERATIONS_URL` | Optional. Literal loopback HTTP origin, default `http://127.0.0.1:4410`. |
| `DALEEL_DIXA_HOST` | Optional. Connector address, default `127.0.0.1`. A non-loopback listener requires TLS. |
| `DALEEL_DIXA_PORT` | Optional. Connector port, default `4414`. |
| `DALEEL_DIXA_TLS_CERT` and `DALEEL_DIXA_TLS_KEY` | Optional pair. PEM certificate chain and key files for direct TLS. |

With a reverse proxy, expose the connector’s HTTPS webhook endpoint and keep Operations on loopback. Forward the original bytes, `X-DIXA-SIGNATURE`, and `X-DIXA-SUBSCRIPTION-ID`. Turn off raw request-body logging on that route.

## Intake contract and redelivery

Use this [route intake contract](operations-intake-contracts.md) to declare the exact metadata the connector forwards.

```json
{
  "version": 1,
  "fields": [
    { "name": "conversationId", "type": "string", "required": true, "maxBytes": 36 },
    { "name": "eventType", "type": "string", "required": true, "maxBytes": 32 }
  ]
}
```

The connector verifies HMAC-SHA256 with the decoded subscription key over the original signed timestamp, a period, and the original JSON bytes. It accepts up to 512 KiB of uncompressed UTF-8 JSON. As a local replay bound, it accepts delivery signatures up to 10 minutes old and allows five minutes of forward clock skew. The request key hashes the signed organization UUID and event UUID. Retry timestamps and event version information stay out of the queued payload. [Dixa signature format](https://docs.dixa.io/docs/webhooks/webhooks-security) · [Dixa event envelope](https://docs.dixa.io/docs/webhooks/webhooks-payloads)

For uploads within 64 KiB over the limit, the connector discards the upload within its request deadline before returning `413`. For larger uploads, it can close the connection while the sender is still uploading. Oversized events never reach the queue.

| HTTP status | Meaning |
| --- | --- |
| `200` | New job safely recorded, duplicate delivery acknowledged, or a different tag or queue ignored. |
| `400`, `403`, `413`, `415` | Invalid event, rejected verification, oversized body, or unsupported content encoding. |
| `410` | The Daleel route is draining or retired. |
| `422` | The event ID conflicts with earlier metadata or the intake contract rejects the projection. |
| `503` | Local Operations did not acknowledge intake. |

Dixa documents up to three retries for network or `5xx` failures, with one minute between retries. It treats `4xx` as permanent. Check the delivery log for failures or missing events and keep a manual intake path available while validating the sandbox. [Dixa retry behavior](https://docs.dixa.io/docs/webhooks/webhooks-guide) · [Dixa delivery monitoring](https://docs.dixa.io/docs/webhooks/webhooks-monitoring)
