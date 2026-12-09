# Daleel submission brief

**Project name** Daleel

**Code** [malawadd/daleel](https://github.com/malawadd/daleel)

**Public v0.4.0 walkthrough** [Daleel buyer handover](https://github.com/malawadd/daleel/releases/download/v0.4.0/Daleel-Buyer-Handover.mp4) · [Captions](https://github.com/malawadd/daleel/releases/download/v0.4.0/Daleel-Buyer-Handover.vtt) · [Original Testnet replay](https://github.com/malawadd/daleel/releases/download/v0.1.0/Daleel-Testnet-Demo.mp4)

Concordium lists the submission deadline as December 9, 2026 at 23:59 UTC, or December 10 at 02:59 in Riyadh, and a maximum video length of three minutes. The linked v0.4.0 walkthrough runs for 2 minutes and 48 seconds. [Sponsor announcement](https://www.concordium.com/article/concordium-trusted-agents-hackathon-encode-club)

**One-line description** Daleel gives buyers control over queued work when an external AI agent changes operators.

## Project description

When an external support agent changes operators, pending customer work needs a new authorization decision. Daleel gives the buyer an encrypted queue and a review console. It checks finalized Concordium custody, holds pending work during the change, and shows exactly which successor, key, endpoint, and data scope the buyer is authorizing. The buyer can retain the same intake route while approving a new HTTPS supplier endpoint. Each release checks authority again before encrypting selected work to the key proved by that endpoint.

On Testnet agent **2045**, two independent local HTTPS listeners handled the outgoing and successor operators. The buyer held two jobs through restart, removed the old endpoint, and proved the replacement owner, key, and endpoint before approving it. The reviewer’s attempt to release a job returned `403`. A separate named dispatcher released one job and received its signed receipt. The other job stayed held. Daleel also recovered the original supplier’s lost reply from its archived signature without another execution. [Two-endpoint Testnet record](operations-endpoint-handover-evidence.json)

Buyers can deploy Zendesk, Intercom, Dixa, Jira Service Management, Linear, Salesforce Service Cloud, and Standard Webhooks routes in one source stack. They can also submit work and recover its job ID through the route-bound HTTP API, Node SDK, or MCP. Suppliers can wrap an existing service and sign a receipt after it confirms completion. Separate signed local Dixa, Jira, and Standard Webhooks events reached the Testnet-backed HTTPS supplier and produced independently verifiable receipts. In the Standard Webhooks rehearsal the Python worker committed once and its acknowledgement was dropped. The supplier recovered the result with one read-only lookup, and the browser queue moved from held to delivered without a reload. Actual vendor tenant delivery remains a pilot acceptance check. [Deploy buyer sources](source-stack.md) · [Dixa proof](operations-dixa-worker-evidence.json) · [Jira proof](operations-jira-worker-evidence.json) · [Standard Webhooks proof](operations-standard-worker-evidence.json)

An evidence recipient can verify a redacted export locally and independently corroborate its recorded owner and runtime key at finalized Testnet checkpoints. [Evidence verification](verify-handover.md)

## Concordium integration

Daleel uses the CIS-8004 Agent Registry for transferable agent identity and CIS-8 for the attached runtime key. Its reader checks the agent, reverse reference and external key owner at one finalized block. Committed transfer and binding events distinguish a handover from a stale credential and prevent an A → B → A round trip from reviving an old approval. [Testnet transactions and reproduction](testnet.md)

The dispatch proof binds the recipient to the finalized owner and attached Ed25519 runtime key. Named buyer reviewers and dispatchers authenticate through the buyer’s private console. The submission demonstrates the Agent Registry and runtime-key attachment components on Testnet. The organizer’s published minimum is meaningful use of at least one Concordium component. [Buyer operator setup](operations-oidc.md) · [Sponsor announcement](https://www.concordium.com/article/concordium-trusted-agents-hackathon-encode-club)

**CCDExplorer submission link** [Daleel agent 2045 ownership transfer](https://ccdexplorer.io/testnet/transaction/c1c0a0a398b764567dbdd3b39b0d95d87f756f5eb245599849120a9dbb7e9b65) · [Successor key attachment](https://ccdexplorer.io/testnet/transaction/afe9017293c6c7d304b49f9b0268899246e21c7e8a1cf3a0e4bf4688c2b4611d) · [Public verifier](operations-successor-endpoint.md#testnet-rehearsal)

## 90-second local practice demo

| Time | Show |
| --- | --- |
| 0–15 s | Open the local practice console and queue two synthetic support jobs on its connected supplier route. |
| 15–35 s | Choose the fixture transfer. Show both jobs held and attach the successor key. |
| 35–55 s | Review the new binding and approve it. Both jobs remain held. |
| 55–75 s | Release one selected job. Open its signed receipt and show the second job held. |
| 75–90 s | Open the signed export. Link to the Testnet evidence for the separate HTTPS origin and named dispatcher. |

Use `npm run operations:console` for the zero-credential practice walkthrough. It reproduces the handover against synthetic authority with one local supplier address and a shared fixture operator. The Testnet rehearsal separately covers a new HTTPS origin and named reviewer and dispatcher. [Testnet endpoint handover](operations-successor-endpoint.md#testnet-rehearsal)

## Path to mainnet and first users

Start with one buyer-controlled support metadata route. Iress’s published Jira Service Management use gives an Australian lead with an established platform to connect. Dott’s documented Dixa and Ada workflow gives a European lead with an independent automation supplier. Cebu Pacific’s Customer Care team gives an APAC lead with a documented Salesforce fallback. Measure installation time, time from finalized reassignment to a verified receipt, and ambiguous outcomes alongside the buyer’s staffed helpdesk. Confirm that the buyer controls outbound dispatch before offering a pilot. Pilot participation remains unconfirmed. [Buyer and partner research](adoption-research.md) · [Pilot runbook](pilot.md)

Mainnet support currently checks a prospective supplier’s registry attachment through read-only preflight. A production rollout would need a Mainnet delivery profile, a rehearsal with an enrolled supplier, redundant node access, and the buyer’s identity and recovery procedures. [Mainnet supplier preflight](mainnet-preflight.md)
