# Daleel dispatch protocol v1

Daleel protects the outbound request at the buyer’s call site. The supplier accepts a metadata challenge and returns a signed, short-lived encryption recipient. The buyer verifies the signer against the current finalized registry binding before requesting job data. The supplier verifies its authorization against current registry state again before starting the job.

## Customer sidecar

`POST /v1/dispatch` accepts `application/json` and a buyer-local bearer token. The bundled listener binds to `127.0.0.1` by default. Applications that already manage service identity and TLS can mount `createBuyerHttpHandler` on a Node HTTP-compatible server.

```json
{
  "routeId": "support-triage",
  "action": "classify-ticket",
  "requestId": "case-0091",
  "job": { "subject": "Synthetic test ticket" }
}
```

The caller supplies a stable request ID for one logical job. The buyer config pins the supplier URL, allowed action, Concordium network and agent. For Node applications, `gate.dispatch(request, loadJob)` defers loading the case until the gate verifies the recipient. The sidecar accepts the JSON at the buyer’s private internal boundary and controls the actual hop to the external supplier.

Successful HTTP requests return the gate result with `evidenceId` and, when available, the `checkpoint`. A `delivered` result carries `receiptId`. A `held`, `denied`, or `uncertain` result carries a machine-readable `reason`. Malformed requests, authentication failures and oversized bodies use standard HTTP status codes. A syntactically valid request that reaches the gate returns HTTP 200 with the application result, including holds. The v1 limit for the JSON job is 64 KiB.

## Supplier proof and encrypted delivery

Both endpoints use the buyer-configured fixed origin. Production integration uses authenticated HTTPS. Explicit loopback HTTP is available for the local fixtures. Use a dedicated supplier token scoped to the buyer’s Daleel routes. The supplier may resolve the token from `tenantId` so separate buyers can use separate credentials. The buyer transport rejects redirects.

| Request | JSON body | Success response |
| --- | --- | --- |
| `POST /daleel/v1/proof` | The complete challenge shown below. | `{ "proof": "<compact JWS>" }` |
| `POST /daleel/v1/jobs` | `{ "challenge": <same challenge>, "envelope": "<compact JWE>" }` | `{ "receiptId": "<opaque ID>" }` |

The challenge is a JSON object with `tenantId`, `routeId`, `action`, `requestId`, `origin`, `chainId`, `tokenId`, `owner`, `custodyEpoch`, `bindingRevision`, `challengeId` and `expiresAt`. The `tokenId` uses the canonical decimal representation of the unsigned Concordium token ID in the pinned registry. `expiresAt` is an integer in Unix milliseconds. The challenge lifetime is at most 60 seconds. Configure the same time source and small clock skew on both hosts.

1. The supplier authenticates the caller and checks that the metadata is scoped to the expected tenant, route, action and registry binding. It generates an ephemeral X25519 recipient key and signs `{ "version": 1, "challenge": <challenge>, "recipient": <public JWK> }` using compact JWS with `alg=Ed25519` and `typ=daleel-proof+jws`. [Ed25519 and X25519](https://www.rfc-editor.org/rfc/rfc8037.html) · [Fully specified Ed25519 JOSE algorithm](https://www.rfc-editor.org/rfc/rfc9864.html)
2. The buyer verifies the JWS with the raw Ed25519 key from Concordium and compares the challenge fields exactly. It encrypts `{ "version": 1, "challenge": <challenge>, "job": <JSON value> }` using compact JWE with `alg=ECDH-ES`, `enc=A256GCM`, `typ=daleel-job+jwe` and `kid=<challengeId>`. The X25519 recipient is the one bound by the signed challenge. [JSON Web Encryption](https://www.rfc-editor.org/rfc/rfc7516.html)
3. The supplier verifies and decrypts the envelope, consumes the challenge and rechecks authority immediately before claiming the job. It runs the handler only after the claim commits. The handler return is represented by an opaque receipt ID. [Concordium CIS-8](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/cis-8.html)

The `authorize(context, keyHex)` hook should confirm the exact tenant, action, current finalized owner and active runtime key. Use `createRegistrySupplierAuthority` for the bundled Concordium reader. Give the supplier its own state store and the public enrollment checkpoint shared by supplier and buyers. The helper checks both authority revisions even if an agent has returned to a previous owner. Both buyer and supplier can call `synchronize()` while idle to persist their finalized cursors. Keep attempts and diagnostic output free of job data, private key material and bearer credentials.

## Recovery and external integrations

Choose a unique request ID per tenant and route and pass it into the underlying job handler for its own idempotency. `SqliteSupplierStore` keeps pending and completed request claims across restarts. A fresh correctly authorized challenge for an already completed request returns the original receipt. A request still pending after an interruption requires adjudication from the supplier’s job system. The supplier operator can use `SqliteSupplierStore.status(request)` to locate the claim without starting work. The memory-backed store is intended for a single demo process and loses claim history on restart.

When a buyer sees `uncertain`, reconcile using the existing request ID and carry any supplier evidence into the buyer’s records. Independent side effects and the SQLite receipt commit are separate operations. Configure the supplier's real worker to persist its own request ID and make the downstream action idempotent. The ephemeral recipient key lives in its supplier worker, so send each proof and delivery to the same worker. Advance, restore or rotate authority only after reading finalized Concordium state. Finalization, observation, sending and supplier execution occur at different times, so track the observation window in any live pilot.

The repo includes an example [Node SDK and Python sidecar integration](../examples/README.md) plus an environment-driven loopback runner in `scripts/buyer.mjs`.
