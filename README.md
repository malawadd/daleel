# Daleel

![Daleel. When the supplier changes, who gets the next ticket?](docs/media/daleel-readme-cover.svg)

Dott uses Dixa for rider support and Ada for automation. Ada documents how an AI agent can close a stuck ride through a backend API. If a support team changes who operates its external triage agent, pending rider tickets still need to reach the right company and server. The team also needs to know whether a missing reply means the work already ran. [Dixa customer story](https://www.dixa.com/customers/dott) · [Ada’s account of the end-ride workflow](https://www.ada.cx/blog/dott-ai-native-cx-team-autonomous-customer-service/)

**Concordium supplies the finalized agent owner and attached runtime key. Daleel gives the buyer control of the next send.** Daleel holds the encrypted queue when that authority changes, verifies that the replacement HTTPS endpoint controls the attached key, and lets the buyer release individual jobs under a reviewed binding. The helpdesk keeps its existing intake route. [Concordium integration](docs/testnet.md)

[See the workflow](#the-buyer-handover-workflow) · [Try it locally](#run-daleel-operations) · [Integrate](#integrate) · [Verify Testnet proof](#verify-the-testnet-handover)

[Live judging workspace](hosted-demo/README.md) runs the Testnet buyer workflow on SvelteKit and Convex, with an optional Concordium Testnet wallet and a real signed delivery receipt.

## The buyer handover workflow

### Queue two tickets and hold dispatch

The walkthrough uses a sample rider-support route. Watch two items enter the queue and remain with the buyer after the supplier authority changes.

![Daleel's delivery queue. An operator queues rider tickets and the route stops dispatch after a supplier authority change.](docs/media/daleel-handover.gif)

### Approve the successor and release one ticket

The buyer reviews the new owner, runtime key, destination, and intake scope. A separate dispatcher chooses the urgent ticket. Daleel records its signed receipt and keeps the other ticket held.

![Daleel's handover review and release. The buyer approves the successor, a different dispatcher selects one ticket, and the queue records one delivery.](docs/media/daleel-review-release.gif)

1. **Accept work.** A signed source event creates one durable job. The buyer sees the job on its existing route.
2. **Hold on change.** A finalized ownership or runtime-key change stops releases. Intake can continue. The queue survives restart.
3. **Review the exact recipient.** Daleel checks the current finalized owner and Ed25519 key. The replacement HTTPS endpoint proves control of that key. The reviewer approves that candidate and the route’s declared data scope.
4. **Send one and check its receipt.** With separate release enabled, a different named operator selects the job. Daleel encrypts it for the verified endpoint and records the supplier’s signed completion. Other jobs stay held. If a reply goes missing, the buyer can reconcile against the original archived receipt.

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

The buyer owns the queue, operator console, and release decision. The supplier owns its HTTPS endpoint and worker. Concordium records authority and key attachment. Ticket payloads stay with the buyer until encrypted delivery to the approved supplier.

## Run Daleel Operations

Download the **source archive** or clone its tag for the console, connectors, and supplier examples. Use the **SDK tarball** to embed Daleel in an existing Node or TypeScript app. [Daleel releases](https://github.com/malawadd/daleel/releases)

Use a patched Node.js 24 release, such as the tested 24.23.0. The source launchers require at least 24.2.0. From the source checkout, install both workspaces, then start the production-built console with a fictional supplier, one shared practice operator, and a local queue. [Node.js entry-point support](https://nodejs.org/download/release/v24.4.0/docs/api/esm.html#importmetamain)

```sh
npm ci
npm ci --prefix demo-ui
npm run operations:console
```

Open the URL printed by the launcher, usually `http://127.0.0.1:3000/operations`. Run `node scripts/operations-console.mjs --ui-port 0` to reuse the compiled console on an available port. Set up separate identities for the [private team console](docs/operations-oidc.md) or run the [named-operator rehearsal](docs/pilot.md#rehearse-and-record-acceptance) to verify independent approval and release.

The practice console uses synthetic authority and one shared operator. It runs the real buyer queue and local supplier, and it can export signed, redacted evidence for offline verification at `/verify`. [Operations setup](docs/operations.md) · [Original script and Testnet replay](docs/testnet.md)

## Integrate

Download a versioned tarball and `SHA256SUMS` from GitHub Releases. Verify the checksum with `sha256sum -c SHA256SUMS`, `shasum -a 256 -c SHA256SUMS` on macOS, or `Get-FileHash -Algorithm SHA256` on Windows against the value in `SHA256SUMS`. Then install the local file from your application directory. The package contains compiled code and TypeScript declarations. [GitHub Releases](https://github.com/malawadd/daleel/releases)

```sh
npm pkg set 'overrides.@concordium/web-sdk.uuid=11.1.1'
npm install ./malawadd-daleel-0.5.0.tgz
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
- [Multi-source deployment](docs/source-stack.md) checks every route binding and payload scope before launching the configured listeners behind a TLS ingress.
- [MCP integrations](examples/customer-mcp/README.md) include route-bound adapters over stdio and authenticated HTTP, plus a direct gate for existing supplier tools.
- [One-route pilot](docs/pilot.md) covers buyer-owned routing, separate operator roles, rollout acceptance, and fallback. [Market research](docs/market-research.md) compares alternative controls. [Adoption research](docs/adoption-research.md) maps specific buyer and integrator prospects across regions.
- [Private team console](docs/operations-oidc.md) maps authenticated identities to distinct Operations roles. [Two-person handover](docs/operations-two-person.md) can require a different operator for release.
- [Supplier preflight](docs/mainnet-preflight.md) checks a public agent's registry attachment at one finalized Mainnet or Testnet checkpoint without credentials.
- [Supplier integration](examples/README.md#supplier-integration) connects an existing private worker to the independently checked proof, encrypted delivery, and signed receipt protocol.

## Verify the Testnet handover

The console can export the handover record and verify its signature against the buyer's signing fingerprint. The clip shows that export and verification in the application.

![Daleel exports signed handover evidence, loads it into its browser verifier, and displays the verified signer.](docs/media/daleel-proof.gif)

On agent **2045**, Daleel held two jobs across a restart, the outgoing HTTPS listener stopped, and the reviewer approved a different HTTPS origin. A named dispatcher released one job and received a signed receipt. The other job stayed held. Daleel also recovered an archived original supplier receipt after the key changed. [Two-endpoint evidence](docs/operations-endpoint-handover-evidence.json) · [Transfer on CCDExplorer](https://ccdexplorer.io/testnet/transaction/c1c0a0a398b764567dbdd3b39b0d95d87f756f5eb245599849120a9dbb7e9b65) · [Successor key attachment](https://ccdexplorer.io/testnet/transaction/afe9017293c6c7d304b49f9b0268899246e21c7e8a1cf3a0e4bf4688c2b4611d)

From a built checkout, verify the public endpoint record against Concordium and check the separately published signed worker receipt. These commands read Testnet and require no wallet credentials.

```sh
node scripts/operations-verify.mjs docs/operations-endpoint-handover-evidence.json
node scripts/operations-worker-verify.mjs docs/operations-standard-worker-evidence.json
```

Signed local Dixa, Jira, and Standard Webhooks events also reached a Testnet-backed supplier and produced worker receipts. Vendor-hosted delivery remains a pilot check. [Dixa proof](docs/operations-dixa-worker-evidence.json) · [Jira proof](docs/operations-jira-worker-evidence.json) · [Standard Webhooks proof](docs/operations-standard-worker-evidence.json) · [Verify a signed export](docs/verify-handover.md)

[Submission brief](docs/submission.md) · [Measured performance](docs/operations-performance.md)

## Support boundary

Daleel supports gated delivery against the pinned Concordium Testnet CIS-8004 and CIS-8 deployment, one Ed25519 supplier proof profile, HTTPS transport, and a local SQLite ledger. Mainnet support checks registry attachment readiness. The bundled fixture opts into loopback HTTP. The gate and supplier each check finalized state before dispatch and execution. A newer block can finalize between a check and a network send. Missing or unverified authority holds work. An ambiguous delivery requires operator reconciliation. A production pilot needs an enrolled supplier, operator authentication, reliable node access, and review of key custody and dispatch boundaries.

Licensed under [Apache-2.0](LICENSE).
