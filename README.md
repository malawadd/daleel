# Daleel

Daleel protects an existing outbound agent call when the service changes operators. It reads the agent's finalized Concordium registry history, applies the customer's local approval, and encrypts each job for the runtime key that proved control. The agent ID and supplier URL can stay the same through a handover.

In the demo, two customers dispatch fictional support tickets to the same service. A transfer holds both routes. Once the successor attaches its runtime key, work resumes only for the customer who preapproved that owner and key. The supplier records an opaque receipt when it actually accepts a job.

[Watch the Testnet walkthrough](https://github.com/malawadd/daleel/releases/download/v0.1.0/Daleel-Testnet-Demo.mp4)

## Run Daleel Operations

Operations is the customer workspace. Connect a supplier, accept tickets from a route-bound intake, check what changed in the agent registry, record a successor approval, and release selected jobs. The queue, reviews, and receipts survive restart. [Operations setup](docs/operations.md)

Use Node.js 24. Start the backend with a fictional supplier and a local practice queue.

```sh
npm ci
npm test
npm run operations
```

Start the SvelteKit console in a second terminal and open `http://127.0.0.1:5173/operations`.

```sh
npm ci --prefix demo-ui
npm run dev --prefix demo-ui -- --host 127.0.0.1
```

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
npm install ./malawadd-daleel-0.1.0.tgz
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
- [MCP example](examples/customer-mcp/README.md) puts Daleel inside a customer MCP tool and controls whether a supplier MCP tool executes.
- [Supplier protocol](docs/protocol.md) specifies the proof, encryption, local policy, and receipt handling.
- [Testnet reproduction](docs/testnet.md) covers the actual custody transfer, key attachment, and finality checks.
- [Submission brief](docs/submission.md) includes the demo script, public evidence, and a path to a pilot.

## Support boundary

Daleel v0.1 supports the pinned Concordium Testnet CIS-8004 and CIS-8 deployment, one Ed25519 supplier proof profile, HTTPS transport and a local SQLite ledger. The bundled fixture opts into loopback HTTP. The gate and supplier check finalized state before dispatch and execution. A newer chain state can finalize between a check and the network send. Daleel holds when it cannot verify the chain or its history. Ambiguous delivery requires receipt reconciliation before a retry. Production work includes a mainnet adapter, reliable node access, and an operational review of key custody and dispatch boundaries.

Licensed under [Apache-2.0](LICENSE).
