# Daleel submission brief

**Project name** Daleel

**Code** [malawadd/daleel](https://github.com/malawadd/daleel)

**Video** [Daleel Testnet walkthrough, 1 minute 43 seconds](https://github.com/malawadd/daleel/releases/download/v0.1.0/Daleel-Testnet-Demo.mp4)

**One-line description** Daleel decides whether it is still safe for an app to send private work to an AI agent after the agent changes operators.

## Project description

An external agent can keep the same service address after its operator changes. A support platform that approved the original operator may keep delivering private tickets even though authority has changed. Daleel gives each customer a local policy and one dispatch point that checks finalized Concordium custody before releasing a job. A signed proof binds the current runtime key and intended recipient to the specific request. Daleel encrypts the job only after the policy and proof pass, then records an opaque supplier receipt.

Two customer apps use the same agent token and supplier endpoint. Both accept the original operator. A finalized transfer holds both until the successor attaches its runtime key. The customer who preapproved that exact successor can resume. The other customer's queue stays on hold for review.

## Concordium integration

Daleel uses the CIS-8004 Agent Registry for transferable agent identity and CIS-8 for the attached runtime key. Its reader checks the agent, reverse reference and external key owner at one finalized block. Committed transfer and binding events distinguish a handover from a stale credential and prevent an A → B → A round trip from reviving an old approval. [Testnet transactions and reproduction](testnet.md)

**CCDExplorer submission link** [Daleel Agent 1999 ownership transfer](https://ccdexplorer.io/testnet/transaction/ebe835b3d0382f44027bb467e10405fc5578be1cd8c732b2ad566ab6e5e0b2a6). The [recorded customer and supplier results](live-flow.json) link each dispatch stage to its finalized block.

## 90-second demo

| Time | Show |
| --- | --- |
| 0–12 s | The same supplier URL and agent ID serve two customers with independent approval policies. Open the SDK call site to show where existing code gives Daleel control of the send. |
| 12–29 s | Send the same fictional job through both customer routes. Show both opaque supplier receipts. |
| 29–49 s | Show the actual finalized transfer in CCDExplorer and the cleared runtime key. Retry both routes. Neither releases a fresh job. |
| 49–75 s | Show the successor's finalized key attachment. Retry the held job. Customer A receives one receipt and Customer B stays on hold. |
| 75–90 s | Show the independently installable package, Python sidecar, public evidence, and what a first customer pilot will measure. |

When showing the browser in replay, point out its mode badge. The Testnet evidence supports the registry changes. The console also runs a credential-free fixture for a judge who wants to install and try the package.

## Path to mainnet and first users

Start with a staging workflow where an external operator handles one narrow action such as support-ticket classification, and the customer controls the actual dispatch point. Invite R Digital's Agent OS as an early technical reviewer and evaluate an independently administered gateway as the second consumer. The pilot measures installation time, time from finalized reassignment to a verified release, jobs held, and unknown delivery needing reconciliation. Compare with the customer's normal OAuth and signed-vendor-notice process. Pilot participation is unconfirmed.

Before carrying production data, support a pinned mainnet deployment and redundant node service, define how suppliers publish custody changes, review key recovery and authorization paths, and document how operations reconcile ambiguous delivery. Keep customer policy and ticket data in the customer's environment. [Agent OS integration](https://www.concordium.com/article/agent-os-protocol-concordium-agent-registry)
