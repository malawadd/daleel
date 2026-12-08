Daleel v0.3.0 lets a buyer approve a successor’s new HTTPS endpoint while retaining the same intake route, contract, and queued work. The supplier proves control of the finalized Concordium runtime key before the buyer can send work.

- **Control the first release.** Named operators can use separate approval and dispatch permissions. An optional single-job canary requires a verified signed receipt before a broader release. [Team access](https://github.com/malawadd/daleel/blob/v0.3.0/docs/operations-oidc.md) · [Canary runbook](https://github.com/malawadd/daleel/blob/v0.3.0/docs/operations-canary.md)
- **Integrate with the existing source.** Signed Zendesk and Intercom adapters queue scoped metadata. The TypeScript intake client lets another application submit work and check its status using a route-bound credential. [Adapter and client setup](https://github.com/malawadd/daleel/tree/v0.3.0#integrate)
- **Recover and review.** An archived supplier receipt can settle an interrupted reply against its recorded send. Signed redacted reports can be exported for a specific approval, verified offline, and cross-checked at finalized Testnet checkpoints. [Recovery and evidence](https://github.com/malawadd/daleel/blob/v0.3.0/docs/operations.md#recovery-and-evidence)
- **Use the public proof.** On Testnet agent 2045, the buyer stopped the original HTTPS listener, verified the successor, and used a separate named dispatcher to deliver one selected ticket. The other ticket stayed held. [Testnet proof and verifier](https://github.com/malawadd/daleel/blob/v0.3.0/docs/operations-successor-endpoint.md#testnet-rehearsal)

Use the source checkout and `npm run operations:console` to open the local practice workspace. Download the tarball and `SHA256SUMS` for a Node.js 24 SDK installation. The narrated walkthrough shows the local fixture and links the separately verified Testnet record. [Setup](https://github.com/malawadd/daleel/tree/v0.3.0#run-daleel-operations)

The buyer’s actual identity provider, helpdesk sandbox, and supplier deployment are separate pilot checks. Mainnet support is read-only preflight. [One-route pilot](https://github.com/malawadd/daleel/blob/v0.3.0/docs/pilot.md)

Released under Apache-2.0.
