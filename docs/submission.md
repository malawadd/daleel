# Daleel submission brief

**Project name** Daleel

**Code** [malawadd/daleel](https://github.com/malawadd/daleel)

**Video** [Daleel buyer handover walkthrough](https://github.com/malawadd/daleel/releases/download/v0.3.0/Daleel-Buyer-Handover.mp4) · [Original Testnet replay](https://github.com/malawadd/daleel/releases/download/v0.1.0/Daleel-Testnet-Demo.mp4)

Concordium lists the submission deadline as December 9, 2026 at 23:59 UTC, or December 10 at 02:59 in Riyadh, and a maximum video length of three minutes. The narrated walkthrough is about two minutes and eleven seconds. [Sponsor announcement](https://www.concordium.com/article/concordium-trusted-agents-hackathon-encode-club)

**One-line description** Daleel gives buyers control over queued work when an external AI agent changes operators.

## Project description

When an external support agent changes operators, pending customer work needs a new authorization decision. Daleel gives the buyer an encrypted queue and a review console. It checks finalized Concordium custody, holds pending work during the change, and shows exactly which successor, key, endpoint, and data scope the buyer is authorizing. The buyer can retain the same intake route while approving a new HTTPS supplier endpoint. Each release checks authority again before encrypting selected work to the key proved by that endpoint.

On Testnet agent **2045**, two independent local HTTPS listeners handled the outgoing and successor operators. The buyer held two jobs through restart, removed the old endpoint, and proved the replacement before approving it. A separate named dispatcher released one job and received its signed receipt. The other job stayed held. Daleel also recovered the original supplier’s lost reply from its archived signature without another execution. [Two-endpoint Testnet record](operations-endpoint-handover-evidence.json)

Buyers can connect signed Zendesk or Intercom events, use the route-bound intake client, or embed the gate in an existing dispatcher. An evidence recipient can verify a redacted export locally and independently corroborate its recorded owner and runtime key at finalized Testnet checkpoints. [Intake client](operations-intake-client.md) · [Zendesk](zendesk.md) · [Intercom](intercom.md) · [Evidence verification](verify-handover.md)

## Concordium integration

Daleel uses the CIS-8004 Agent Registry for transferable agent identity and CIS-8 for the attached runtime key. Its reader checks the agent, reverse reference and external key owner at one finalized block. Committed transfer and binding events distinguish a handover from a stale credential and prevent an A → B → A round trip from reviving an old approval. [Testnet transactions and reproduction](testnet.md)

**CCDExplorer submission link** [Daleel agent 2045 ownership transfer](https://ccdexplorer.io/testnet/transaction/c1c0a0a398b764567dbdd3b39b0d95d87f756f5eb245599849120a9dbb7e9b65) · [Successor key attachment](https://ccdexplorer.io/testnet/transaction/afe9017293c6c7d304b49f9b0268899246e21c7e8a1cf3a0e4bf4688c2b4611d) · [Public verifier](operations-successor-endpoint.md#testnet-rehearsal)

## 90-second demo

| Time | Show |
| --- | --- |
| 0–15 s | Show two support jobs on the buyer’s existing route while the outgoing supplier is authorized. |
| 15–35 s | Simulate finalized transfer in the local console. Show both holds and the newly attached successor key. |
| 35–55 s | Stage the successor endpoint and review the exact binding and intake scope. Approve and show both jobs still held. |
| 55–75 s | Use a separate dispatcher to send one selected job. Open its signed receipt and show the second job held. |
| 75–90 s | Show the signed export and real Testnet proof, then point to the route intake SDK and the one-route buyer pilot. |

Point out the console's local fixture badge during the guided walkthrough. The public Testnet verification independently reads the registry and key history for the live rehearsal. A judge can run the full console without wallet credentials through `npm run operations:console`.

## Path to mainnet and first users

Start with a staging support-metadata route controlled by the buyer. Gainsight and Upwork are research leads because they publicly used third-party automation. Concentrix is an integration prospect, and R Digital is a prospective registry integration reviewer. Rehearse alongside the buyer’s staffed helpdesk, measure installation time, time from finalized reassignment to a verified receipt, and ambiguous outcomes. Compare with the buyer's existing credential rotation and vendor notice process. Pilot participation remains unconfirmed. [Buyer research](market-research.md) · [Pilot runbook](pilot.md)

The Mainnet preflight checks a prospective supplier's registry attachment using a pinned deployment and trusted TLS node. Before carrying production data, exercise a real enrolled Mainnet supplier, enable redundant node access, integrate operator identity, and rehearse key recovery, uncertain receipt handling, and backups. Keep customer policy and work in the customer's environment. [Mainnet supplier preflight](mainnet-preflight.md)
