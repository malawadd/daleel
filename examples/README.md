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

`node --env-file=.env examples/provider/serve.mjs` starts the sample HTTPS listener. Set the supplier variables in [`.env.example`](../.env.example) and use a certificate for the policy's origin. The sample independently checks the current key, owner, and authority revision before issuing a proof and again before accepting a job. Replace its fictional ticket handler with the supplier's idempotent action. [Wire protocol](../docs/protocol.md)
