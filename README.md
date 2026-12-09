# Daleel

Daleel gives customers control over queued work when a third-party agent changes operators. It checks finalized Concordium ownership and runtime keys, holds work during a change, and lets a customer approve the new binding. The selected jobs are then encrypted for the runtime key that proved control. The buyer can keep the same intake route even if the independently operated supplier changes its HTTPS endpoint.

On Concordium Testnet agent **2006**, two jobs remained held after transfer and through a restart. After explicit approval, only the selected job went to the successor. On agent **2044**, Daleel recovered a signed receipt from the original supplier after the successor attached its key. The buyer verified the saved delivery without another execution. [Selected release evidence](docs/operations-testnet-evidence.json) · [Historical receipt evidence](docs/operations-historical-receipt-evidence.json)

On agent **2045**, the buyer switched to a different HTTPS listener, verified the old receipt offline, and released only one job through a separate named dispatcher. A later rehearsal used the standalone HTTPS runner to deliver to a Python worker and verify its signed supplier receipt. [Endpoint handover evidence](docs/operations-endpoint-handover-evidence.json) · [Python worker evidence](docs/operations-provider-worker-evidence.json)

[Watch the buyer handover walkthrough](https://github.com/malawadd/daleel/releases/latest/download/Daleel-Buyer-Handover.mp4) · [Original Testnet walkthrough](https://github.com/malawadd/daleel/releases/download/v0.1.0/Daleel-Testnet-Demo.mp4)

For the console, webhook connectors, and supplier examples, download the **source code archive** for your release or clone its tag. For embedding the TypeScript and Node API in an existing app, use the **SDK tarball** in the release assets. [Daleel releases](https://github.com/malawadd/daleel/releases)

```mermaid
flowchart LR
    Source[Helpdesk or event producer] --> Intake
    subgraph Buyer[Buyer deployment]
        Intake[Webhook connector or MCP intake] --> Queue[Encrypted Operations queue]
        Console[SvelteKit operator console] -->|Review and release| Queue
    end
    Registry[Concordium finalized authority] -.-> Queue
    Registry -.-> Supplier[Supplier HTTPS endpoint]
    Queue -->|Selected encrypted job| Supplier
    Supplier -->|Signed completion receipt| Queue
    Supplier --> Worker[Supplier-managed worker]
```

## Run Daleel Operations

Connect a supplier, accept work from a route-bound intake, review an authority change, and release or close selected jobs. Approvals and receipts survive restart. The console can export signed, redacted evidence for local verification at `/verify`. [Operations setup](docs/operations.md)

Use a patched Node.js 24 release, such as the tested 24.23.0. The source launchers require at least 24.2.0. From the source checkout, install both workspaces, then start the production-built console with a fictional supplier, one shared practice operator, and a local queue. [Node.js entry-point support](https://nodejs.org/download/release/v24.4.0/docs/api/esm.html#importmetamain)

```sh
npm ci
npm ci --prefix demo-ui
npm run operations:console
```

Open the URL printed by the launcher, usually `http://127.0.0.1:3000/operations`. Run `node scripts/operations-console.mjs --ui-port 0` to reuse the compiled console on an available port. Set up separate identities for the [private team console](docs/operations-oidc.md) or run the [named-operator rehearsal](docs/pilot.md#rehearse-and-record-acceptance) to verify independent approval and release.

## Run the original replay

Use Node.js 24. The demo fixtures generate local keys and use fictional jobs. [Testnet evidence](docs/testnet.md) shows how to verify the real registry history from public data.

```sh
npm ci
npm test
npm run demo
```

Start the SvelteKit console and open `http://127.0.0.1:5173/replay`.

```sh
npm ci --prefix demo-ui
npm run dev --prefix demo-ui -- --host 127.0.0.1
```

Send two jobs, advance through the transfer and reattachment checkpoints, and send again at each stage. The console runs the actual package and supplier over local HTTP. Fixture mode uses a synthetic ledger. Testnet replay pins the three real blocks and requires the rehearsal operator's local runtime keys. See the [Testnet instructions](docs/testnet.md).

## Integrate

Download a versioned tarball and `SHA256SUMS` from GitHub Releases. Verify the checksum with `sha256sum -c SHA256SUMS`, `shasum -a 256 -c SHA256SUMS` on macOS, or `Get-FileHash -Algorithm SHA256` on Windows against the value in `SHA256SUMS`. Then install the local file from your application directory. The package contains compiled code and TypeScript declarations. [GitHub Releases](https://github.com/malawadd/daleel/releases)

```sh
npm pkg set 'overrides.@concordium/web-sdk.uuid=11.1.1'
npm install ./malawadd-daleel-0.4.0.tgz
```

The root override keeps the Concordium SDK on a patched transitive UUID release. npm takes overrides from the consuming app's `package.json`. [npm overrides](https://docs.npmjs.com/cli/v11/configuring-npm/package-json#overrides) · [UUID advisory](https://github.com/advisories/GHSA-w5hq-g745-h8pq)

Create a `DaleelGate` with a reader, persistent customer store, policy and pinned supplier transport. Replace the selected application's outbound dispatch with a lazy callback so held jobs never load private data.

```ts
const result = await gate.dispatch(
  { routeId: 'support-triage', action: 'classify-ticket', requestId: ticketId },
  () => store.loadTicket(ticketId),
);
```

- [Node and Python quickstarts](examples/README.md) show direct SDK use and the authenticated local HTTP sidecar.
- [Typed intake client](docs/operations-intake-client.md) lets an upstream application queue jobs and check their status using its route credential.
- Signed helpdesk intake supports [Zendesk tickets and triggers](docs/zendesk.md), [Intercom ticket types](docs/intercom.md), [Dixa conversation tags](docs/dixa.md), and [Jira Service Management issue creation](docs/jira.md).
- [Standard Webhooks](docs/standard-webhooks.md) accepts buyer-owned producers and Hookdeck relay deliveries, plus narrowly scoped Dodo and Replicate events.
- [Salesforce Service Cloud intake](docs/salesforce.md) receives an authenticated Flow callout for one buyer-owned Case record type.
- [Linear issue intake](docs/linear.md) queues approved-team escalations through a signed issue-created webhook.
- [Multi-source deployment](docs/source-stack.md) checks each connector’s route binding and launches the configured local listeners together.
- [MCP integrations](examples/customer-mcp/README.md) include route-bound adapters over stdio and authenticated HTTP, plus a direct gate for existing supplier tools.
- [One-route pilot](docs/pilot.md) covers buyer-owned routing, separate operator roles, rollout acceptance, and fallback. [Market research](docs/market-research.md) compares alternative controls. [Adoption research](docs/adoption-research.md) maps specific buyer and integrator prospects across regions.
- [Private team console](docs/operations-oidc.md) maps authenticated identities to distinct Operations roles. [Two-person handover](docs/operations-two-person.md) can require a different operator for release.
- [Evidence verification](docs/verify-handover.md) checks the signature locally and can corroborate the binding at the recorded Concordium Testnet checkpoints.
- [Supplier preflight](docs/mainnet-preflight.md) checks a public agent's registry attachment at one finalized Mainnet or Testnet checkpoint without credentials.
- [Supplier integration](examples/README.md#supplier-integration) connects an existing private worker to the independently checked proof, encrypted delivery, and signed receipt protocol.
- [Testnet reproduction](docs/testnet.md) covers the actual custody transfer, key attachment, and finality checks.
- [Submission brief](docs/submission.md) includes the demo script, public evidence, and a path to a pilot.

## Support boundary

Daleel supports gated delivery against the pinned Concordium Testnet CIS-8004 and CIS-8 deployment, one Ed25519 supplier proof profile, HTTPS transport, and a local SQLite ledger. Mainnet support checks registry attachment readiness. The bundled fixture opts into loopback HTTP. The gate and supplier each check finalized state before dispatch and execution. A newer block can finalize between a check and a network send. Missing or unverified authority holds work. An ambiguous delivery requires operator reconciliation. A production pilot needs an enrolled supplier, operator authentication, reliable node access, and review of key custody and dispatch boundaries.

Licensed under [Apache-2.0](LICENSE).
