# Linear issue intake

Daleel accepts newly created issues for one Linear organization, webhook, and team. The buyer chooses a route and controls release to its supplier. The adapter queues the issue UUID and event type. Title, description, attachments, assignees, labels, issue URLs, and actor details stay in Linear. [Linear webhook payload](https://linear.app/developers/webhooks#webhook-payload) · [Issue webhook fields](https://github.com/linear/linear-solutions/blob/main/integration_guides/scenarios/03-webhooks/README.md#issue-webhook-data)

Linear's case study describes how Klaviyo routes support-reported bugs from Zendesk into Linear and has a product manager review work before assigning some issues to Cursor. A buyer could rehearse a separate metadata-only triage route at that review boundary alongside its existing engineering process. [Klaviyo customer case](https://linear.app/customers/klaviyo)

## Verify locally

```powershell
npm run build
node --test test/linear-connector.test.mjs
```

The fixture signs synthetic Linear events, holds jobs through simulated supplier transfer and restart, and checks that a fresh redelivery reuses the original job. The buyer approves the successor and sends only the selected issue, whose signed supplier receipt is available in Operations. Verify real webhook setup and redelivery separately in the buyer's Linear sandbox.

## Connect a sandbox team

1. Connect a test supplier in [Daleel Operations](operations.md) and create a dedicated route intake credential. Apply the intake contract below.
2. In Linear, ask a workspace administrator to create an **Issue** webhook for one sandbox team with the HTTPS URL `https://your-host.example/webhooks/linear/issue-created`. Record the signing secret and the organization, webhook, and team UUIDs. [Create and query webhooks](https://linear.app/developers/webhooks#getting-started-with-linear-webhooks)
3. Start the connector. Create a synthetic issue in the configured team and verify that Linear receives `200` and Operations has exactly one job. Update the existing issue and confirm there is still one job. Keep a staffed Linear queue available for work the supplier cannot receive.
4. Test a transient intake outage in the sandbox. Compare the first request and retry in Linear's delivery logs, and verify whether Linear sends a renewed signed timestamp. Check that a delayed or rejected delivery remains visible in Linear so an operator can handle it there.

```powershell
node --env-file=.daleel-private/linear.env scripts/linear-webhook.mjs
```

| Environment variable | Value |
| --- | --- |
| `DALEEL_LINEAR_SIGNING_SECRET` | Required. The Linear webhook signing secret as shown in webhook settings, 16–256 printable non-space ASCII characters. |
| `DALEEL_LINEAR_ORGANIZATION_ID` | Required. The signed `organizationId` UUID. |
| `DALEEL_LINEAR_WEBHOOK_ID` | Required. The signed `webhookId` UUID for this subscription. |
| `DALEEL_LINEAR_TEAM_ID` | Required. The signed `data.teamId` UUID for routed issues. |
| `DALEEL_INTAKE_TOKEN` | Required. The selected Daleel route's intake credential. |
| `DALEEL_OPERATIONS_URL` | Optional. Literal loopback HTTP origin, default `http://127.0.0.1:4410`. |
| `DALEEL_LINEAR_HOST` | Optional. Connector address, default `127.0.0.1`. A non-loopback listener requires TLS. |
| `DALEEL_LINEAR_PORT` | Optional. Connector port, default `4416`. |
| `DALEEL_LINEAR_TLS_CERT` and `DALEEL_LINEAR_TLS_KEY` | Optional pair. PEM files for direct TLS. |

For reverse-proxy deployment, expose the signed webhook path over HTTPS and preserve the raw body and `Linear-Signature` header. Disable body logging for that path. Keep Operations on loopback. [Linear signature verification and delivery requirements](https://linear.app/developers/webhooks#securing-webhooks)

## Intake contract and redelivery

```json
{
  "version": 1,
  "fields": [
    { "name": "issueId", "type": "string", "required": true, "maxBytes": 36 },
    { "name": "eventType", "type": "string", "required": true, "maxBytes": 13 }
  ]
}
```

The connector accepts up to 512 KiB of uncompressed UTF-8 JSON. It verifies the HMAC-SHA256 of the raw bytes and accepts a signed `webhookTimestamp` within 60 seconds of the receiver clock. The request key hashes the lowercase organization and issue UUIDs joined with `:` and prefixes the hex digest with `linear:`. An eligible redelivery shares that key across process restarts and can return the already queued job. [Linear signature verification](https://linear.app/developers/webhooks#securing-webhooks) · [Buyer intake contract](operations-intake-contracts.md)

| Status | Meaning |
| --- | --- |
| `200` | Job durably accepted, a duplicate acknowledged, or a different event or team ignored. |
| `400`, `401`, `403`, `413`, `415` | Malformed input, failed signature or freshness, wrong organization or webhook, oversized body, or unsupported encoding. |
| `410`, `422` | Route closed, earlier metadata conflicts, or the route's intake contract rejects the fields. |
| `503` | Operations did not acknowledge intake. |

Linear's developer reference describes a five-second response window and retry delays of one minute, one hour, and six hours. It leaves renewal of the signed timestamp on retries unspecified. A retry with an expired timestamp receives `401`. Rehearse recovery alongside the buyer's staffed Linear workflow before relying on automated redelivery. [Linear delivery behavior](https://linear.app/developers/webhooks#how-does-a-webhook-work)
