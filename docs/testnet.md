# Concordium Testnet rehearsal

Daleel reads the official Testnet through Concordium gRPC. The reader uses the finalized block hash for the agent, reverse reference and active CIS-8 key, and checks that they identify the same agent and account. It walks bounded, contiguous finalized blocks for custody and binding events between checkpoints. A module change, history gap or invalid binding prevents a verified authorization.

## Verify the recorded transfer

This reads the chain without loading wallet files or submitting any transactions.

```sh
npm ci
npm run build
node scripts/testnet-smoke.mjs
```

[The recorded evidence](testnet-evidence.json) covers agent **1997** on CIS-8004 `<12802,0>` and CIS-8 `<12801,0>`.

| Stage | Finalized block | Evidence |
| --- | --- | --- |
| Initial owner and key | `51821500` | Both the agent record and the CIS-8 binding resolve to the outgoing account. [Registration](https://ccdexplorer.io/testnet/transaction/52c20d6c556a854223956156d223cdb9ca9885ce4f43a147fd28fb3a0e75b852) |
| Transfer | `51821510` | The same token belongs to the successor. Its old reference is cleared in the transfer transaction. [Ownership transfer](https://ccdexplorer.io/testnet/transaction/2a3e5b2fba297fbc5ba6bcec8b5ea131c65f852177ae9c9354bd938ca54cac86) |
| Successor reattachment | `51821515` | The same token has the successor’s separate key. Both ownership lookups resolve to the successor. [Reattachment](https://ccdexplorer.io/testnet/transaction/3d16a4441f4c263566f1e73a5199b0af776e26e27edb3c9f917da677ba9849f5) |

The smoke run also rejects changed checkpoint data and explicit historical reads outside their replay window. Pass a different public evidence file as an optional argument to verify your run. For explicit `read()` calls, the reader defaults to a 512-block reconciliation window. A customer-operated Testnet node can be selected with `new ConcordiumTestnetReader({ endpoint: { host: 'testnet-node.example.com', port: 20000 } })`. The connection still requires TLS and validates the full Testnet genesis and both registry module pins. Caches and request limits are isolated by endpoint.

## Replay limits and live evidence

The buyer gate, Operations monitor, and supplier authority now advance an older cursor through bounded segments. Each check walks and verifies at most 64 finalized blocks by default and saves the progress to SQLite. It holds dispatch while a segment ends behind the observed finalized head. The `CHAIN_HISTORY_CATCHING_UP` result identifies the verified checkpoint and, where present, its `historyTarget`. A partial checkpoint remains eligible for subsequent replay after a restart. An operator can check the queue during catch-up and let the background checks advance the cursor.

Use `replayBatchBlocks` from 1 to 512 to tune a reader for its node. Each batch must fit within `maxHistoryBlocks`. The Operations service and the example supplier accept the same setting as `DALEEL_GRPC_REPLAY_BLOCKS`. The public node can throttle cold scans and a node without the necessary historical blocks cannot recover a cursor. Use a customer-operated Testnet gRPC endpoint with accessible history when needed. Raising local limits does not raise the public node’s request capacity. [Concordium public Testnet node](https://docs.concordium.com/en/mainnet/tutorials/setup-env.html#concordium-node-on-testnet)

On December 8, 2026 a read-only catch-up for agent 2006 processed 792 consecutive Testnet blocks in 50 segments and reached the observed finalized head. This run limited segments to 16 blocks and waited nine seconds between them to reduce pressure on the public endpoint. It began 530 blocks behind and the head continued advancing during the check. Testnet had no custody changes for this agent in the measured interval. The separate handover rehearsal verifies the known transfer and attachment, and the offline regression exercises transfer and restart within a historical backfill. [Catch-up record](operations-catchup-evidence.json) · [Handover record](operations-testnet-evidence.json)

The [live flow record](live-flow.json) covers agent **1999**. Both buyers delivered before transfer. Both held without loading the pending job after transfer. Only Customer A resumed after reattachment. Repeating the successful request returned the same stored receipt. The record contains actual supplier receipts and finalized block coordinates for each decision.

- [Original agent registration](https://ccdexplorer.io/testnet/transaction/818278564bf8347f3d6d5a63ab912908b4e8a3870a79482efb496a59d222ab51)
- [Ownership transfer and cleared reference](https://ccdexplorer.io/testnet/transaction/ebe835b3d0382f44027bb467e10405fc5578be1cd8c732b2ad566ab6e5e0b2a6)
- [Successor reattachment](https://ccdexplorer.io/testnet/transaction/0699c3b5dc22a47e0bc1021e5a0ffdd4e980f7a6314f59559cc19264513ff212)

The release-candidate run repeated the same two-customer result on agent **2000** with independent supplier history checks enabled. It observed two completed receipts before transfer, no new receipt during the hold, and one successor receipt after reattachment. A separate run used the documented supplier and Node example over trusted HTTPS to deliver one encrypted ticket to the current Testnet successor. [Transfer](https://ccdexplorer.io/testnet/transaction/fdae04f29d58a7b7636241a062d5429504bc2cd31dbff53c35002bcf626c8855) · [Successor reattachment](https://ccdexplorer.io/testnet/transaction/c740854706aaa86092b7b89069f4438d3fdffe593bbcf8149a7aec2074a44cf8)

Run `npm run testnet:read -- docs/live-flow.json` to verify these blocks using the public node. With the rehearsal session's local runtime keys, `npm run demo -- --session live-evidence` runs the same supplier and buyer code against those finalized snapshots in replay mode. Use `npm run testnet:full -- --session my-fresh-run --evidence my-live-flow.json` for a new run with the two operator wallets.

## Run a fresh handover

Create two distinct disposable Concordium Testnet accounts and request faucet CCD on both. Export only their separate Testnet account signing files. You can use a single Testnet identity for the two accounts. [Concordium Testnet and wallet setup](https://docs.concordium.com/en/mainnet/tutorials/setup-env.html)

Set `DALEEL_PRIVATE_DIR` to a private directory outside the checked-out repository. Put `outgoing.export` and `successor.export` there, or use the two file-path overrides `DALEEL_OUTGOING_ACCOUNT_EXPORT` and `DALEEL_SUCCESSOR_ACCOUNT_EXPORT`. The script verifies the Testnet genesis and both pinned modules before signing. The supplier’s two new runtime keys are generated in the private session directory. Their CIS-8 ownership proofs are signed locally, and all chain writes occur on Concordium Testnet.

```sh
node scripts/testnet-rehearsal.mjs prepare --session my-run
node scripts/testnet-rehearsal.mjs transfer --session my-run
node scripts/testnet-rehearsal.mjs rebind --session my-run --evidence my-testnet-evidence.json
node scripts/testnet-smoke.mjs my-testnet-evidence.json
```

`prepare` registers both runtime keys and mints an agent with the outgoing key. After testing the original route, run `transfer` and verify both customers hold. Then run `rebind` and verify that the approving customer alone can resume. Each step re-reads the finalized result and writes a public transaction hash into the session journal. `show --session my-run` prints the public journal. Private key files stay in the private directory. Keep the journal if a submitted transaction times out so it can be reconciled before another write.

If you already host an Agent Card, provide `--card-url` and `--card-file` together at `prepare`. The script compares the publicly served HTTPS bytes against the local file and commits the hash at registration. The recorded transfer uses registry ownership and the CIS-8 key proofs.
