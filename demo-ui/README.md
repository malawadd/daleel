# Daleel SvelteKit console

The customer operations console connects supplier routes, queues jobs, reviews custody changes, and releases selected work. It shows supplier receipts and the customer's audit trail. The earlier two-customer walkthrough is available at `/replay`.

When multiple suppliers are connected, **Overview** shows routes that need attention first, with held and uncertain job counts and the age of the oldest open work. Select a count to open that route’s matching queue. The address retains the supplier and status filter.

Queue counts cover the full selected route. Status filters query the service, and **Load more** retrieves older jobs. Search covers the jobs currently loaded in the workspace. After approving a handover, open **Activity**, select the route and download its signed evidence.

In **Activity**, filter the audit trail by supplier or view all suppliers. Use **Load older events** to read earlier decisions. Open a job and expand **Job history** for its own timeline.

Select up to 12 jobs for a release. The selection stays on the current supplier route as you change filters or search. Review each selected job and its request ID in the release dialog.

Open a queued or held job and choose **Close without sending** to end that request. Daleel records your reason in the audit trail.

Use **Drain route** on a supplier card to stop new intake and finish open jobs. When the work queue has no open jobs, **Retire route** clears the stored supplier token and keeps that route available for history and evidence.

For a job needing reconciliation, choose **Signed receipt** to import the original supplier’s `.jws` or `.txt` file up to 8 KiB. Daleel verifies the recorded send and shows how the receipt was confirmed. Use **Manual outcome** when confirming directly with the supplier.

When connecting a supplier, set a [buyer intake contract](../docs/operations-intake-contracts.md) with the Zendesk metadata preset or custom fields. The queue shows the accepted fields, and handover review shows the same scope and its digest. Use a new route ID to change an existing contract.

## Run locally

From the repository root, build Daleel and start the operations service.

```sh
npm ci
npm run build
npm run operations
```

In a second terminal, run the console and open the URL Vite prints.

```sh
cd demo-ui
npm ci
npm run dev
```

`/` opens the operations workspace. It reads `http://127.0.0.1:4410` by default. Set server-side `DALEEL_OPERATIONS_URL` for a different loopback origin and `DALEEL_OPERATIONS_TOKEN` for the Testnet operator credential. The credential is supplied from the SvelteKit server. Use the console directly over loopback. [Operations setup](../docs/operations.md)

When the bridge uses a [named Operations credential](../docs/operations-operators.md), the console identifies the operator and their role. Operator permissions control which changes are available. Queue, activity, and evidence remain accessible with a read role.

With [two-person handover](../docs/operations-two-person.md) enabled, the queue shows the named approver on the route. A different named operator releases every job under the reviewed approval, including jobs that arrive later. An older approval without a named operator needs a new review.

To run the earlier walkthrough, start `npm run demo` from the repository root and open `/replay`. Its default bridge is `http://127.0.0.1:4401`, and `DALEEL_DEMO_URL` sets a different loopback origin. [Recording and replay instructions](../docs/testnet.md)

## Check and run the Node build

```sh
npm run check
npm run build
npm start
```

`npm start` binds the built console to `127.0.0.1:3000` by default. Open that local address so the browser and SvelteKit use the same origin. The operations routes require a loopback client address and reject forwarded requests. Use the separate [SDK and private HTTP integrations](../README.md) to connect another application.

For a private team deployment, configure an existing [OIDC proxy](../docs/operations-oidc.md). The console verifies each operator's signed identity and the backend applies their named permissions.
