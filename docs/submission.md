# Daleel submission brief

**Project name** Daleel

**Code** [malawadd/daleel](https://github.com/malawadd/daleel)

**Video** [Daleel Operations walkthrough](https://github.com/malawadd/daleel/releases/download/v0.2.0/Daleel-Operations-Walkthrough.mp4) · [Original Testnet replay](https://github.com/malawadd/daleel/releases/download/v0.1.0/Daleel-Testnet-Demo.mp4)

**One-line description** Daleel gives buyers control over queued work when an external AI agent changes operators.

## Project description

An external agent can keep the same service address after its operator changes. A support platform that approved the original operator may keep delivering work even though authority has changed. Daleel gives the customer an encrypted queue and a review console. It checks finalized Concordium custody, holds pending work, and shows the buyer the exact operator and key that changed. The buyer can approve a successor, release selected work, and close unwanted jobs. Each release checks authority and challenges the runtime key again before encrypting the job for its recipient.

The full Testnet rehearsal held two jobs across restart, rejected the original review after the binding changed, then delivered exactly one selected job after explicit successor approval. The buyer received one opaque supplier receipt and the other job remained in its queue. Sources can integrate through signed Zendesk ticket events, the generic HTTP intake, or their existing code using the TypeScript gate. [Operations test record](operations-testnet-evidence.json) · [Zendesk setup](zendesk.md) · [SDK and sidecar examples](../examples/README.md)

## Concordium integration

Daleel uses the CIS-8004 Agent Registry for transferable agent identity and CIS-8 for the attached runtime key. Its reader checks the agent, reverse reference and external key owner at one finalized block. Committed transfer and binding events distinguish a handover from a stale credential and prevent an A → B → A round trip from reviving an old approval. [Testnet transactions and reproduction](testnet.md)

**CCDExplorer submission link** [Daleel Agent 2006 ownership transfer](https://ccdexplorer.io/testnet/transaction/85089015df99f57c7a1629592f0fb11b6af000fb7cac378e6e31d35c3b81f9c1). [Successor key attachment](https://ccdexplorer.io/testnet/transaction/b9b9a53fc41b7176acab2bded2fb66ecc9ada2ba58eea85d9fe607814ddd6bf5) · [Public verifier and local setup](operations.md)

## 90-second demo

| Time | Show |
| --- | --- |
| 0–15 s | Open the Operations queue with two support jobs. Show the connected supplier, agent ID, and approved runtime key. |
| 15–35 s | Transfer authority and show both holds. Open the old and successor bindings side by side after the new key is attached. |
| 35–55 s | Record and submit the approval. Show both jobs still held. Select one and confirm its release. |
| 55–75 s | Open the supplier receipt. Show the second job still held and download the signed handover record. |
| 75–90 s | Show the public Testnet transfer and attachment, then point to the Zendesk connector and Mainnet preflight. |

Point out the console's local fixture badge during the guided walkthrough. The public Testnet verification independently reads the registry and key history for the live rehearsal. A judge can run the full console without wallet credentials through `npm run operations:console`.

## Path to mainnet and first users

Start with a staging support-metadata route. A customer-owned queue and a supplier willing to participate are prerequisites. Gainsight and Upwork are buyer research leads because they publicly used third-party support automation. R Digital is a prospective integration reviewer. Measure installation time, time from finalized reassignment to a verified receipt, jobs held, and any ambiguous deliveries. Compare the same transition with the buyer's ordinary credential rotation and signed vendor notices. Pilot participation remains unconfirmed. [Market and pilot brief](market-research.md)

The Mainnet preflight checks a prospective supplier's registry attachment using a pinned deployment and trusted TLS node. Before carrying production data, exercise a real enrolled Mainnet supplier, enable redundant node access, integrate operator identity, and rehearse key recovery, uncertain receipt handling, and backups. Keep customer policy and work in the customer's environment. [Mainnet supplier preflight](mainnet-preflight.md)
