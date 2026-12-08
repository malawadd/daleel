# Jira Service Management Cloud intake

Use a signed Jira Cloud admin webhook to queue newly created work items from one buyer-controlled service project. A Jira administrator configures the webhook. The connector receives events with the webhook secret and writes to one Daleel route with its own intake bearer. Support staff keep using Jira Service Management while Daleel operators review supplier handovers and release selected jobs.

## Verify locally

From the source checkout, use Node.js 24.2 or newer and install the root dependencies. The test uses signed synthetic Jira data, the published Atlassian HMAC test vector, a real HTTP intake and a persistent Operations fixture.

```sh
npm ci
npm run build
node --test test/jira-connector.test.mjs
```

The test verifies raw-body signatures, exact project filtering, one queue record after a restart and retry, and release by the buyer. A real Jira Cloud delivery requires the buyer's tenant and webhook configuration.

A separate rehearsal sent a signed synthetic Jira event through a buyer-held queue to the local HTTPS supplier for Concordium Testnet agent 2045. The buyer released the job, the Python worker committed once, and the supplier recovered its dropped acknowledgement with one read-only lookup. The retry retained the original job. Verify the signed receipt against the finalized Testnet key from a built checkout. [Rehearsal record](operations-jira-worker-evidence.json)

```sh
node scripts/operations-worker-verify.mjs docs/operations-jira-worker-evidence.json
```

## Connect a buyer sandbox

1. Choose a dedicated Jira Service Management sandbox project. Record its numeric project ID and its JQL project key. Connect the approved supplier in [Daleel Operations](operations.md#connect-a-real-testnet-supplier), assign a separate route-bound intake token, and set the intake contract below.
2. In Jira, sign in with **Administer Jira** permission. Go to **Settings → System → Advanced → WebHooks**. Create an admin webhook at `https://your-host.example/webhooks/jira/issue-created`. Select the issue-created event, keep the body enabled, and use project JQL such as `project = HELP`. Generate a unique high-entropy webhook secret and copy it into the buyer's private connector configuration. Use a separate webhook secret and intake route for each pilot source. [Manage Jira webhooks](https://support.atlassian.com/jira-cloud-administration/docs/manage-webhooks/) · [Secure admin webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/#secure-admin-webhooks)
3. Expose the connector path through the buyer's HTTPS proxy. Forward the request bytes and `X-Hub-Signature` intact, disable logging of request bodies and credentials, and keep the Operations listener on loopback. The signed Jira body can contain customer data even though the connector only forwards the issue ID and event type.
4. Start the connector on the same host as Operations. Create a synthetic request through the Jira Service Management portal, then an out-of-scope issue. Verify the public endpoint receives the authorized creation, the buyer sees its bare issue ID, and no supplier work starts until a Daleel operator releases the queued job. If the route is unavailable, handle tickets in the staffed Jira queue and disable the webhook while reconciling. [Jira Service Management request API](https://developer.atlassian.com/cloud/jira/service-desk/rest/api-group-request/#api-rest-servicedeskapi-request-post) · [One-route pilot](pilot.md)

```sh
node --env-file=.daleel-private/jira.env scripts/jira-webhook.mjs
```

| Setting | Value |
| --- | --- |
| `DALEEL_JIRA_SIGNING_SECRET` | Required. The admin webhook's signing secret, copied exactly. |
| `DALEEL_JIRA_PROJECT_ID` | Required. The numeric ID of the selected project. |
| `DALEEL_INTAKE_TOKEN` | Required. The bearer assigned to this Daleel intake route. |
| `DALEEL_OPERATIONS_URL` | Optional literal loopback HTTP origin. Default `http://127.0.0.1:4410`. |
| `DALEEL_JIRA_HOST` | Optional listener address. Default `127.0.0.1`. A non-loopback listener requires TLS. |
| `DALEEL_JIRA_PORT` | Optional listener port. Default `4417`. |
| `DALEEL_JIRA_TLS_CERT` and `DALEEL_JIRA_TLS_KEY` | Optional paired PEM paths when the connector terminates TLS. |

## Intake contract and delivery

The connector accepts a single `X-Hub-Signature` with the `sha256=` prefix and verifies HMAC-SHA256 over the raw JSON request bytes. The request body is limited to 256 KiB. It reads the signed `webhookEvent`, `issue.id` and `issue.fields.project.id`, then queues only two metadata fields. Issue keys, descriptions, customer details and attachments stay out of the queued payload.

```json
{
  "version": 1,
  "fields": [
    { "name": "ticketId", "type": "string", "required": true, "maxBytes": 20 },
    { "name": "eventType", "type": "string", "required": true, "maxBytes": 32 }
  ]
}
```

The job request ID is `jira:<projectId>:<issueId>`. The project and issue IDs come from the verified body, so retries and repeat notifications for the same issue retain one queue record even if the issue key changes. Jira also provides a delivery identifier header that stays stable during retries, which can be used for delivery diagnostics. The connector does not include that header in the queued metadata. [Jira webhook payloads and retries](https://developer.atlassian.com/cloud/jira/platform/webhooks/#retry-policy)

The endpoint acknowledges an accepted item, a duplicate or an authenticated out-of-scope event with HTTP `200`. If the connector misses its Operations acknowledgement, it returns `503` so Jira can retry. The original request may already have committed. Check the original `jira:<projectId>:<issueId>` with the [intake status endpoint](operations-intake-status.md) or let Jira retry the same issue. Before enabling the webhook, verify the connector’s token and expected route with [source preflight](operations-intake-client.md#check-a-connector-preset-before-going-live). Test retry behavior in the buyer sandbox and match Jira's work item IDs to Daleel's queue acknowledgements.

## First buyer fit

Atlassian's Iress case describes a customer portal that sends requests to a staffed first-line Product Support queue and uses Jira automation to escalate when specialists are needed. It names the Head of Support Operations and Systems as an owner of the migration. That team is a plausible integration owner for one supervised classification route. Compare the existing staffed queue and native escalation first. A proposal would need a separately operated supplier and Iress approval. [Iress customer workflow](https://www.atlassian.com/customers/iress)
