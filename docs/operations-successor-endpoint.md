# Change a supplier endpoint during a custody handover

When the same registered Concordium agent transfers to a new owner, the buyer can review a new supplier HTTPS origin and bearer while keeping the existing Daleel route. The tenant, chain, agent token, action, original enrollment, intake contract, intake credential, queued jobs, and request IDs stay with that route. Changes to the agent token or contracted payload require a new route. [Route lifecycle](operations-lifecycle.md) · [Intake contracts](operations-intake-contracts.md)

1. Configure the approved successor HTTPS origin in `DALEEL_OPERATIONS_SUPPLIER_ORIGINS` before staging. Give the buyer a dedicated bearer through a private channel. The new supplier runtime must implement Daleel’s proof and encrypted delivery endpoints and validate the same original on-chain enrollment and route details. Use the same tenant and action on both sides. [Operations deployment](operations.md#connect-a-real-testnet-supplier) · [Supplier protocol](protocol.md)
2. Wait for the custody transfer and successor runtime attachment to finalize. Observe the held route. A buyer administrator stages the new origin and bearer against that exact review. Staging encrypts the credential locally and leaves the original active configuration in place. Daleel sends no request to the staged supplier at this step.
3. A reviewer confirms the staged origin alongside the finalized owner, key, custody epoch, binding revision, and data scope. During approval, Daleel sends a short-lived proof challenge containing metadata to the candidate, verifies the signature against the attached key, and checks finalized authority again. It switches the active origin and bearer together only after those checks succeed. The buyer can approve with the old supplier offline or removed from the allowlist.
4. A dispatcher selects the jobs to send. Approval leaves the queue on hold until a release action. If the [two-person policy](operations-two-person.md) is enabled, a different named operator must release. Compare the supplier receipt for the first selected job with the deployed origin and leave the other jobs held until ready.

A staged endpoint can be canceled or replaced by an administrator. Replacing it creates a new candidate ID. Staged credentials expire after 30 minutes or at the route expiry, whichever comes first. After a replacement, expiration, or finalized binding change, inspect the route and stage again using the latest review. The monitor and startup remove expired credential ciphertext from the live record. Protect historical backups according to the customer’s recovery policy.

## API

Send these action bodies to `POST /v1/operations/action` with the appropriate named operator bearer. Use the current `route.review.id` from an `observe` response. The staging response returns an updated review and `route.pendingSuccessorEndpoint.id`. Copy both current IDs into the approval. That review includes the proposed origin and binding, so an outdated review cannot switch another endpoint.

```json
{
  "type": "stage-successor-endpoint",
  "routeId": "support-triage",
  "reviewId": "<current-review-id>",
  "origin": "https://successor.example.com",
  "supplierToken": "<privately-provisioned-bearer>",
  "note": "Successor provided a new endpoint after transfer."
}
```

```json
{
  "type": "approve",
  "routeId": "support-triage",
  "reviewId": "<updated-review-id>",
  "successorEndpointId": "<staged-endpoint-id>",
  "note": "Verified the successor’s endpoint and finalized binding."
}
```

Use `{ "type": "cancel-successor-endpoint", "routeId": "support-triage", "successorEndpointId": "<staged-endpoint-id>", "note": "Cancel this endpoint." }` to withdraw a candidate. When approving with a pending candidate, include the candidate ID explicitly. The stored `route.policy.origin` remains the original enrollment origin. SDK consumers can use `supplierOrigin(route.policy)` to identify the active destination.

## Recover and verify

The local audit records the prior and approved origins alongside the approval. The [signed handover export](operations.md#recovery-and-evidence) shows the destination used for the scoped approval. A historical signed receipt still verifies against the original recorded attempt and signing key. Bring the archived receipt from that supplier through a trusted channel. Importing it makes no call to either supplier and does not resend the job. [Historical receipt protocol](protocol.md#signed-completion-receipts)

After switching successfully, revoke the old supplier bearer with its issuer. The route no longer needs that bearer. Keep unresolved execution with the reconciliation owner until the supplier outcome is established. When restoring a paired backup, reconcile effects since the snapshot before resuming. An earlier backup may still contain the prior active or staged credential. [Paired recovery](operations-recovery.md)

The localhost HTTP regression uses two independent supplier listeners and bearer secrets, a simulated ledger, real proofs and encrypted delivery, and a buyer restart during staging. It also covers stale, canceled and expired proposals and a signed receipt whose old origin has been removed. Run it from a built checkout.

```powershell
npm run build
node --test test/operations-successor-endpoint.test.mjs
```

## Testnet rehearsal

On Concordium Testnet agent **2045**, two independent local HTTPS listeners served the outgoing and successor operators. Both used finalized Testnet authority. The customer removed the outgoing origin from its allowlist, stopped its listener, and approved the replacement while retaining the queue. The approving operator received a 403 when trying to release. A separate dispatcher sent one selected job to the successor, while the second job remained held. The original receipt was verified offline after the switch. [Rehearsal evidence](operations-endpoint-handover-evidence.json)

Check the finalized transfer, attachment, and authority at each recorded receipt with the read-only verifier. The evidence file also records what the local buyer and supplier processes observed during the HTTPS rehearsal.

```powershell
npm run operations:verify -- docs/operations-endpoint-handover-evidence.json
```

To repeat this with disposable Testnet accounts, follow the [Testnet setup](testnet.md) and use a fresh session name and evidence path.

```powershell
node scripts/operations-testnet.mjs --write-testnet --session endpoint-rehearsal --move-endpoint --lost-reply --evidence .daleel-private/endpoint-rehearsal.json
```
