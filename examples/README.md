# Integrate Daleel from a separate project

## Node application

Download the published tarball or run `npm ci` and `npm pack` in the Daleel checkout. Follow the [installation commands](../README.md#integrate) from the receiving application's directory, then copy `customer-node/send.mjs` there. The sample imports `@malawadd/daleel` by name and protects the real call that loads and sends one private job.

```sh
node send.mjs --fixture outside-app-001
```

The fixture requires the Daleel demo bridge running on the same machine. It connects to `http://127.0.0.1:4401` and obtains the buyer policy and public chain replay from that bridge. Use a different request ID per new job. Use `--job path/to/job.json` to load synthetic test data from a file. The library requests that file only after verifying the supplier proof.

To use the official Testnet reader instead, omit `--fixture`. Point `DALEEL_ROUTE_POLICY_FILE` to your reviewed policy JSON and set `DALEEL_TENANT_ID` and `DALEEL_SUPPLIER_TOKEN`. Keep the optional `DALEEL_GATE_DB` path private and separate for each buyer.

```sh
node --env-file=.env send.mjs --job fictional-ticket.json customer-case-001
```

## Python application or an internal workflow

The standalone Python example uses the standard library and Daleel’s private HTTP endpoint. It can run in an unrelated repository against the demo’s loopback buyer.

```sh
python send.py --fixture python-app-001
```

To deploy your own buyer listener, copy [the environment template](../.env.example) to `.env`, then provide the route policy file, tenant, dedicated supplier token and buyer-local token. Start it from the Daleel checkout.

```sh
npm run build
node --env-file=.env scripts/buyer.mjs
```

The running buyer refreshes finalized authority on startup and every 20 seconds by default, including when no jobs arrive. Set `DALEEL_SYNC_INTERVAL_MS` to an integer between 1,000 and 120,000 for your environment. The Testnet reader still checks the chain again before sending each job. If you supply another Concordium Testnet TLS gRPC endpoint, use `DALEEL_GRPC_HOST` and `DALEEL_GRPC_PORT`. After a shutdown longer than the reader’s supported replay window, verify the current supplier and review a new enrollment.

In the Python process, export the buyer-local token as `DALEEL_BUYER_TOKEN`. Pass the internal endpoint as `--url` or `DALEEL_BUYER_URL`. The example defaults to the buyer port `7357` on loopback. `--route` and `--action` select the matching permitted operation.

```sh
python send.py --job fictional-ticket.json customer-case-002
```

Both examples print one JSON result. Exit code `0` means delivered, `2` means Daleel returned held, denied or uncertain, and `1` means a client or transport error. An uncertain result needs reconciliation using the same request ID before a retry. [Dispatch protocol](../docs/protocol.md)

## Enroll a live Testnet supplier

Use the [example route policy](route-policy.example.json) as the JSON template. It records Daleel’s historical successor binding and uses a placeholder service origin. For your own approved supplier, read the registered agent from a current finalized checkpoint with `ConcordiumTestnetReader.read(tokenId)`. Review the returned `owner` and `keyHex` with the supplier through your onboarding process. Save a route policy that binds those exact values to the intended service.

```js
import { ConcordiumTestnetReader, TESTNET_CHAIN_ID } from '@malawadd/daleel';

const tokenId = '2333'; // Replace with your approved agent's decimal token ID.
const reader = new ConcordiumTestnetReader();
const state = await reader.read(tokenId);
if (!state.active || !state.keyHex) throw new Error('The supplier needs an active Ed25519 attachment.');

const policy = {
  routeId: 'support-triage',
  action: 'classify-ticket',
  origin: 'https://supplier.example.com',
  chainId: TESTNET_CHAIN_ID,
  tokenId,
  enrollment: { checkpoint: state.checkpoint, owner: state.owner, keyHex: state.keyHex },
  expiresAt: Date.now() + 86_400_000,
};
```

A reviewed preapproval can add `successor: { owner, keyHex, expiresAt }` for a specific incoming operator and runtime key. Save the policy after reviewing the supplier, route and any successor approval. A buyer that keeps the same policy sees an unapproved transfer held for review.

## Supplier integration

The supplier runs the proof and delivery handler at the approved HTTPS origin. Both buyers and supplier use the same finalized enrollment checkpoint for that route. Each buyer makes its own decision about the successor. The supplier keeps its account signing credentials separate from the registered runtime key used by the handler.

`node --env-file=.env examples/provider/serve.mjs` starts the sample HTTPS listener. Set the supplier variables in [`.env.example`](../.env.example) and use a certificate for the approved origin. The sample independently checks the current key, owner, and authority revision before issuing a proof and again before accepting a job. For a new reviewed endpoint, set `DALEEL_SUPPLIER_PUBLIC_ORIGIN` to the new origin and keep the original enrollment in the policy file. [Wire protocol](../docs/protocol.md)

The HTTPS listener forwards authorized work to an existing service on the same host. It reads `DALEEL_SUPPLIER_WORKER_URL` and `DALEEL_SUPPLIER_WORKER_TOKEN` from its settings. Use a different token from `DALEEL_SUPPLIER_TOKEN`. Configure the worker to listen only on loopback and give it just the worker token. Start the included standard-library Python worker with the `classify-ticket` action to rehearse the integration. The example accepts `ticketId`, `conversationId`, `issueId`, or an opaque `resourceId` from a Standard Webhooks source. Your own worker can implement the action that matches the buyer’s intake contract.

```sh
python examples/provider/worker.py --port 7758 --database .daleel-private/worker.sqlite
```

The worker accepts `POST /v1/supplier-work` with the bearer token and the JSON fields `tenantId`, `routeId`, `action`, `requestId`, and `job`. Its `Idempotency-Key` is the lowercase SHA-256 of the UTF-8 JSON array `[tenantId, routeId, action, requestId]` without extra spaces. Use it as the unique key for the action's durable write. Return HTTP `204` and echo the same `Idempotency-Key` header after committing the work. Return the same confirmation if a repeated request matches the already committed work. Refuse different content under that key. The Python sample uses one SQLite transaction for the synthetic result and its key.

The listener archives a signed receipt after the worker confirms that exact action. With the default configuration, HTTP `202`, a timeout, or a mismatched key leaves the buyer's job uncertain. Compare the worker's committed records before any retry or manual resolution. The worker call defaults to a two-second deadline. Keep it within the buyer's delivery timeout. To use an existing JavaScript runtime directly, supply its idempotent action to `createSupplierHandler` as `executeJob`. To call a local service from another Node process, use `createLoopbackSupplierWorker` with that handler. [Signed receipt recovery](../docs/protocol.md#signed-completion-receipts)

For a worker that supports a durable completion lookup, set `DALEEL_SUPPLIER_WORKER_COMPLETION_URL` to a separate path on the same loopback origin. The Python example serves this at `/v1/supplier-work/completion`. After a transport failure or HTTP `5xx`, the adapter makes one authenticated `GET` with the `Idempotency-Key` and `X-Daleel-Request-SHA256` headers. The digest is the lowercase SHA-256 of the original UTF-8 POST body. The lookup returns HTTP `204` and echoes both headers only for a matching committed action. The adapter then archives its normal signed receipt. Reserve up to one extra second for the lookup within the delivery deadline. A missing or mismatched result leaves the buyer’s job uncertain. Completions written by the earlier worker still deduplicate through the POST path.

On December 8, 2026 UTC, the standalone HTTPS supplier listener used the current attachment of Concordium Testnet agent 2045 and forwarded a synthetic job to a separate Python process. The rehearsal inspected one committed classification in the worker database. It also verified that replaying the source request returned the original delivered job. Run the following command after building the repo to check the archived receipt signature and the finalized owner and runtime key with public read-only queries. [Testnet receipt and checkpoints](../docs/operations-provider-worker-evidence.json)

```sh
node scripts/operations-worker-verify.mjs
```

A second Testnet rehearsal dropped the Python worker’s HTTP `204` after it had committed. The supplier checked completion with one `GET`, archived the receipt, and the buyer recorded one delivered job. The local logs contained one `POST` and one `GET`, and the database contained one committed result. Check that signed receipt against the finalized key with the same verifier. [Acknowledgement recovery evidence](../docs/operations-worker-acknowledgement-evidence.json)

```sh
node scripts/operations-worker-verify.mjs docs/operations-worker-acknowledgement-evidence.json
```
