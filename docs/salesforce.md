# Salesforce Service Cloud Case intake

A buyer-owned Salesforce Flow can queue a newly created Case from one record type after Salesforce saves the Case. The Flow authenticates to the buyer's HTTPS connector using a dedicated bearer from a Salesforce Named Credential. The connector uses a second credential for the private Daleel route. Salesforce remains the system of record and the staffed fallback queue.

## Verify locally

Use Node.js 24.2 or newer. From the source checkout, run the synthetic Flow callout against the Operations fixture. The test checks the independent credentials and exact record type, deduplicates a Case across restart, and confirms that a named dispatcher can release one held job after a different operator approves the successor.

```sh
npm ci
npm run build
node --test test/salesforce-connector.test.mjs
```

The fixture uses local HTTP and synthetic case creation and custody events. Validate the actual Flow, Named Credential permissions, and buyer HTTPS proxy in a Salesforce sandbox before using live work.

## Configure one Case record type

1. In the Salesforce sandbox, choose a dedicated Case record type and a staffed queue. Get the organization ID from Company Information and the record type ID from setup. Use their 18-character forms. Set up [Daleel Operations](operations.md#connect-a-real-testnet-supplier) with the approved supplier, the buyer-owned route, and a dedicated route intake token. Configure the intake contract below. [Organization IDs](https://help.salesforce.com/s/articleView?id=000006019&language=en_US&type=1) · [CASESAFEID](https://help.salesforce.com/s/articleView?id=platform.customize_functions_casesafeid.htm&language=en_US)
2. Create an External Credential named `DaleelCaseFlow` with authentication protocol **Custom** and a dedicated Named Principal. Store the independently generated Flow bearer as the principal's `FlowToken` authentication parameter. Define the custom header `Authorization` with the formula `{!'Bearer ' & $Credential.DaleelCaseFlow.FlowToken}`. Give the Flow's running identity access to the External Credential Principal using a restricted permission set and verify that identity in the sandbox. The Salesforce principal stores only its callout credential. [Encrypted parameters and custom headers](https://help.salesforce.com/s/articleView?id=sf.nc_custom_headers_and_api_keys.htm&language=en_US&type=5) · [Principal access](https://help.salesforce.com/s/articleView?id=sf.nc_enable_ext_cred_principal.htm&language=en_US&type=5)
3. Create a Named Credential for the buyer's HTTPS origin using that External Credential. Turn off **Generate Authorization Header** and enable **Allow Formulas in HTTP Header**. Point the Flow callout to `/webhooks/salesforce/case-created` on that origin. Forward only the connector path through the buyer's proxy and keep Operations on loopback. Preserve the authorization header, omit the bearer and body from proxy logs, and generate separate per-route credentials. [Named Credential setup](https://help.salesforce.com/s/articleView?id=sf.nc_custom_headers_and_api_keys.htm&language=en_US&type=5)
4. In Flow Builder create a record-triggered Flow on **Case**, select **A record is created**, and set the entry condition to the pilot record type. Select **Actions and Related Records** and add the HTTP Callout to the asynchronous path so the Salesforce Case commits first. Use the Named Credential and a `POST` action. For the action's sample request and response, use the JSON below. Assign only the four text fields in the request. Set `orgId` to the approved sandbox organization ID, `recordTypeId` from the Case's record type, and `caseId` from the Case's record ID. Use `CASESAFEID` when a field supplies a 15-character value. [Asynchronous record-triggered Flow](https://help.salesforce.com/s/articleView?id=platform.flow_considerations_trigger_record.htm&language=en_US&type=5) · [HTTP Callout request configuration](https://help.salesforce.com/s/articleView?id=sf.flow_http_callout_configure.htm&language=en_US&type=5)

```json
{
  "schema": "daleel.salesforce.case-created.v1",
  "orgId": "00D000000000001EAA",
  "recordTypeId": "012000000000001AAA",
  "caseId": "500000000000001AAA"
}
```

```json
{ "accepted": true, "duplicate": false }
```

Start the connector on the Operations host using its private environment file.

```sh
node --env-file=.daleel-private/salesforce.env scripts/salesforce-webhook.mjs
```

| Setting | Purpose |
| --- | --- |
| `DALEEL_SALESFORCE_FLOW_TOKEN` | Required. The secret sent by the Salesforce Named Credential. Use at least 32 URL-safe characters and a different value from the Daleel intake token. |
| `DALEEL_SALESFORCE_ORG_ID` | Required. The approved sandbox or deployment organization’s 18-character ID. |
| `DALEEL_SALESFORCE_RECORD_TYPE_ID` | Required. The approved 18-character Case record type ID. |
| `DALEEL_INTAKE_TOKEN` | Required. The bearer bound to the buyer's Daleel route. |
| `DALEEL_OPERATIONS_URL` | Optional literal loopback HTTP origin, default `http://127.0.0.1:4410`. |
| `DALEEL_SALESFORCE_HOST` | Optional listener address, default `127.0.0.1`. A non-loopback listener requires TLS. |
| `DALEEL_SALESFORCE_PORT` | Optional listener port, default `4418`. |
| `DALEEL_SALESFORCE_TLS_CERT` and `DALEEL_SALESFORCE_TLS_KEY` | Optional paired PEM files when the connector terminates TLS. |

## Intake contract and fault handling

The connector authenticates the Flow principal before reading the 2 KiB JSON envelope. It checks the configured organization and record type, then normalizes the 18-character Case ID and queues only the ID and event type. The queue uses `salesforce:<orgId>:<caseId>` as its request identity. Replaying the same Case through the same intake route keeps a single item.

```json
{
  "version": 1,
  "fields": [
    { "name": "ticketId", "type": "string", "required": true, "maxBytes": 18 },
    { "name": "eventType", "type": "string", "required": true, "maxBytes": 23 }
  ]
}
```

Use the Flow fault path to record the Case ID and flag the item for a Salesforce operator. A successful HTTP `200` acknowledges either durable intake or a duplicate. A temporary queue failure returns `503`. Confirm your specific Flow's retry behavior in the sandbox, and plan for an operator to check the queue by request ID and re-submit the same approved metadata if the Flow does not redeliver. The Case stays open in the staffed Salesforce queue while that happens. Enable the route on staged cases first, compare one eligible and one excluded Case, exercise one failed callout, and confirm that no supplier receives work before buyer approval and release. [Flow fault paths](https://help.salesforce.com/s/articleView?id=sf.flow_build_logic_fault.htm&language=en_US&type=5) · [One-route pilot](pilot.md)

Salesforce's October 23, 2026 Nestlé case describes Service Cloud classification with draft review in the same staffed queue, and names Ryan Birch as Global Head of CX and Digital Growth. That workflow supplies a baseline for testing a separate support supplier. A Daleel pilot would require a buyer-controlled route to an independently operated recipient. [Nestlé B2B service case](https://www.salesforce.com/customer-stories/nestle/agentic-b2b-service/)
