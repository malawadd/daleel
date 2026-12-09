# Standard Webhooks intake

Use a signed notification to enqueue work on one buyer-owned Operations route. A reconciliation supplier can receive a payment reference after the buyer releases it, or a review supplier can pick up a completed model run by its prediction ID. The connector acknowledges eligible events after Operations records the job. It has no supplier credentials and never releases jobs.

## Pick a source profile

| Profile | Accepted event | Source setting |
| --- | --- | --- |
| `canonical` | One exact event `type` with an opaque `data.id` | `DALEEL_STANDARD_WEBHOOKS_EVENT_TYPE` |
| `dodo` | `payment.succeeded` with `data.payload_type: "Payment"` and `data.payment_id` | `DALEEL_STANDARD_WEBHOOKS_BUSINESS_ID` |
| `replicate` | A terminal prediction, `succeeded`, `failed`, or `canceled`, with the exact `version` | `DALEEL_STANDARD_WEBHOOKS_MODEL_VERSION` |

A buyer-controlled producer can sign the canonical shape below. If you use Hookdeck Event Gateway, filter and transform the source into this shape, and select **Standard Webhooks** destination authentication with a dedicated secret. Hookdeck documents that this mode signs every attempt, preserves a stable message ID across retries, and uses `webhook-*` headers. Its separate `x-hookdeck-signature` scheme does not match this connector. [Hookdeck destination signing](https://hookdeck.com/changelog/standard-webhooks)

```json
{"type":"task.ready","data":{"id":"task_004"}}
```

For Dodo Payments, use a dedicated destination subscribed to `payment.succeeded` with the endpoint signing key and the expected business ID. Dodo’s dashboard **Testing** tab sends signed examples. Its CLI mock trigger sends unsigned examples. The `dodo` profile supports Dodo’s documented prefixed or unprefixed base64 signing key. [Dodo Webhooks and signed testing](https://docs.dodopayments.com/developer-resources/webhooks) · [Dodo webhook payload types](https://github.com/dodopayments/dodopayments-typescript/blob/main/src/resources/webhook-events.ts)

For Replicate, configure the prediction’s webhook with `webhook_events_filter: ["completed"]` and pin its 64-character model version. The listener checks that version and translates the terminal status to `prediction.succeeded`, `prediction.failed`, or `prediction.canceled`. Events without the pinned version are acknowledged without queueing. Replicate issues a signing key per user or organization. Only connect that key and model version directly to one buyer destination. If you need separate destinations for the same key and version, use a trusted relay with filtering and separate destination secrets. [Replicate signature verification](https://replicate.com/docs/topics/webhooks/verify-webhook) · [Replicate events and retries](https://replicate.com/docs/topics/webhooks/receive-webhook)

The three profiles share one listener implementation. The connector has been tested locally with signed vendor-shaped requests. Live Hookdeck, Dodo, and Replicate accounts have not been exercised.

In a Testnet rehearsal, a locally signed canonical event reached a private buyer queue and appeared held in the SvelteKit console. After the buyer released it, the HTTPS supplier for Concordium agent 2045 delivered it to the local Python worker. The supplier recovered a dropped acknowledgement with a read-only lookup. The job moved to delivered in the browser without a page reload, and the signed receipt verified at finalized block 51857639. [Rehearsal record](operations-standard-worker-evidence.json)

```sh
node scripts/operations-worker-verify.mjs docs/operations-standard-worker-evidence.json
```

## Configure the buyer route

1. Connect an Operations route and issue its dedicated intake token. Use one listener per independent producer scope. Give each source on the route a unique, stable lowercase alias. Keep that alias when rotating the secret.
2. Set a private environment for the listener. This example uses the canonical profile. Switch the profile and source setting together for Dodo or Replicate.

```dotenv
DALEEL_OPERATIONS_URL=http://127.0.0.1:4410
DALEEL_INTAKE_TOKEN=<buyer-route-intake-token>
DALEEL_STANDARD_WEBHOOKS_SIGNING_SECRET=<producer-signing-key>
DALEEL_STANDARD_WEBHOOKS_SOURCE_ID=partner-triage
DALEEL_STANDARD_WEBHOOKS_PROFILE=canonical
DALEEL_STANDARD_WEBHOOKS_EVENT_TYPE=task.ready
```

3. Build and start the listener. Its default address is `127.0.0.1:4419`. Use `DALEEL_STANDARD_WEBHOOKS_HOST` and `DALEEL_STANDARD_WEBHOOKS_PORT` to set the bind address and port.

```sh
npm run build
node --env-file=.env.standard-webhooks scripts/standard-webhooks.mjs
```

4. Expose only `POST /webhooks/standard-webhooks` to the producer over HTTPS. A TLS-terminating proxy can leave the listener on loopback. Preserve the raw body and three signature headers and keep request-body logging disabled. A non-loopback listener requires both `DALEEL_STANDARD_WEBHOOKS_TLS_CERT` and `DALEEL_STANDARD_WEBHOOKS_TLS_KEY`. The Operations API stays private on literal loopback.

The job payload has exactly three strings. Use the equivalent Operations intake contract below when connecting a new route.

```json
{
  "version": 1,
  "fields": [
    {"name":"sourceId","type":"string","required":true,"maxBytes":64},
    {"name":"eventType","type":"string","required":true,"maxBytes":96},
    {"name":"resourceId","type":"string","required":true,"maxBytes":128}
  ]
}
```

Daleel keeps only the source alias, event type, and resource ID in the job payload. Use opaque resource IDs. Payment details, customer information, prediction prompts, output links, event timestamps, and other original body fields stay out of the queue. The route’s release policy still governs who can receive the selected metadata.

## Authentication and delivery behavior

The connector verifies symmetric `v1` signatures over `webhook-id.webhook-timestamp.<raw body>` using HMAC-SHA256. It checks a five-minute window in both directions and limits uncompressed JSON bodies to 512 KiB. Separate sources should use different keys. With one configured key, a multi-signature header can authenticate using any matching `v1` entry. Asymmetric signatures and alternate signature header names are outside this listener’s protocol scope. [Standard Webhooks specification](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)

Retries need a newly signed attempt timestamp as they age and the same `webhook-id` throughout. Operations deduplicates using a hash of the configured source alias and signed ID, including after a restart. Changing unrelated data on an attempt does not change the projected job. Reusing the same signed ID for a different projected event returns a conflict.

| HTTP | Outcome |
| --- | --- |
| `200` with `accepted: true` | Operations acknowledged the job. `duplicate: true` means it already existed. |
| `200` with `ignored: true` | A valid signed delivery was outside the configured event selection. |
| `403` | Invalid signature, delivery time, or Dodo business scope. |
| `410` | The route is draining or retired and cannot accept this new job. Send the work to the buyer’s fallback. |
| `422` | A signed ID conflicts with existing work, or the job violates the buyer’s data contract. |
| `503` | Operations did not acknowledge within the intake budget or was unavailable. Let the producer retry with the same message ID. |

Run the signed loopback test, including restart, hold, successor review, and release, after building.

```sh
node --test test/standard-webhooks-connector.test.mjs
```
