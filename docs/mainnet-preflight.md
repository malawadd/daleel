# Concordium supplier preflight

Check whether a supplier’s registered agent has the runtime key attachment Daleel expects before planning an integration. The command reads one finalized checkpoint using a trusted TLS gRPC node. You only need the network and the numeric CIS-8004 agent token ID. The report gives the registry result and identifies the node and checkpoint used to verify it.

```powershell
npm run build
node scripts/operations-preflight.mjs --network mainnet --token 5123
node scripts/operations-preflight.mjs --network testnet --token 2006
```

Use `--grpc-host HOST --grpc-port PORT` to check against a trusted TLS node you operate. The full network genesis and both contract modules must still match. Programmatic callers can use `preflightConcordiumSupplier({ network: 'mainnet', tokenId: '5123' })` from `@malawadd/daleel`.

## Read the result

| Status | Registry observation |
| --- | --- |
| `eligible` | The active agent, its reverse reference and the active CIS-8 key binding agree on the same owner and supported Ed25519 runtime key. |
| `agent-not-found` | The pinned registry has no record for the supplied token ID at the checked block. |
| `inactive` | The registry marks the agent inactive. |
| `missing-attachment` | The active agent has no external reference. |
| `unsupported-attachment` | The active agent’s reference uses another registry or a key profile outside Daleel’s `solana:mainnet` Ed25519 profile. |
| `unverified-attachment` | The active agent points to a candidate key, but the reverse reference or active binding is absent or disagrees. |

The CLI prints a report and exits with code 0 when it can determine one of these statuses. A wrong network, unfinalized block, changed module, unreadable state, or unavailable node returns an error and exit code 1. An `eligible` report measures registry attachment readiness at the checked block. Supplier authorization still requires proof of key possession, approval, and ongoing finalized history checks in the actual dispatch workflow. The preflight makes no transactions, signs no messages, and requests no wallet credentials. Daleel Operations uses the Testnet deployment for live gated delivery. [Daleel proof protocol](protocol.md)

On December 8, 2026, a live read reported `missing-attachment` for Agent OS Protocol’s active Mainnet agent **5123** and `eligible` for Daleel’s active Testnet agent **2006**. An agent's registry state and the latest block can change after that read. [Agent OS Protocol’s registration](https://www.concordium.com/article/agent-os-protocol-concordium-agent-registry) · [Daleel Testnet evidence](operations-testnet-evidence.json)

## Deployment and trust

| Network | Official TLS gRPC | CIS-8004 instance | CIS-8 instance |
| --- | --- | --- | --- |
| Mainnet | `grpc.mainnet.concordium.software:20000` | `<10082,0>` | `<10081,0>` |
| Testnet | `grpc.testnet.concordium.com:20000` | `<12802,0>` | `<12801,0>` |

On December 8, 2026, the public nodes and Concordium's hosted `contract_info` tool agreed that both deployments used CIS-8004 module `0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb` and CIS-8 module `3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd`. Daleel pins those versions and reads the current agent, reverse reference and binding against one finalized block. The report trusts the chosen node's RPC view of finality and state. It does not independently verify consensus certificates or contract state proofs. [Concordium's hosted registry tools](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/mcp-service.html) · [Concordium gRPC API](https://docs.concordium.com/concordium-grpc-api/)
