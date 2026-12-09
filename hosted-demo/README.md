# Daleel live judging workspace

Daleel gives the buyer a way to stop a support queue when an agent changes operators. This SvelteKit workspace uses live Concordium Testnet authority and an isolated Convex queue. It can deliver a synthetic support ticket to the staging supplier over HTTPS, then verify and display the fresh signed receipt.

## Try the workflow

1. In **Delivery queue**, start a five-minute watch for the pre-enrolled staging agent. Wait for the finalized owner and runtime key in **Last observed binding**.
2. Add the two rider-support samples. Open the handover review and approve the verified supplier endpoint and current key.
3. Select one ticket, then choose **Release selected**. The second stays queued. Open the released ticket’s receipt to inspect the signed challenge and ciphertext digest. **Activity** shows the session’s observed changes and delivery receipts.
4. To test your own agent, connect Concordium Wallet for Web on **Testnet** in the browser where the extension is installed. Unlock the extension and approve a Testnet account if prompted. Watch an agent you own or mint a disposable one from the wallet panel and resolve its finalized transaction. Register a hosted supplier key in CIS-8, then attach it to the agent and wait for a verified block. Each transaction goes through your wallet. Hosted runtime keys are for testing and expire within 24 hours. [Concordium wallet connection guide](https://docs.concordium.com/en/mainnet/docs/browser-wallet/connect-app.html)
5. For a custody change, queue a ticket and make a real transfer to another Testnet account while the watch is running. Switch to that account, register and attach its successor key, and review the new binding before releasing. Use an agent and two accounts you control.

If your connected Testnet account needs CCD for transaction fees, choose **Get Testnet CCD**. Daleel uses Concordium's official Testnet faucet and shows the transaction link. The faucet funds an eligible account once, before its first incoming transaction. [Concordium faucet guide](https://docs.concordium.com/en/mainnet/tutorials/plt/request-ccd.html)

The staging operator can pre-enroll an external HTTPS supplier implementing [the Daleel protocol](../docs/protocol.md). Its endpoint and bearer are provisioned together. The built-in supplier handles the full wallet flow without a separate adapter deployment by the judge.

## Run against local Convex

Use Node 24 and run these commands from `hosted-demo/`.

```sh
npm ci
npm run convex:sync
npx convex deployment select local
npx convex dev
```

For an unlinked checkout, set `CONVEX_AGENT_MODE=anonymous` when starting `npx convex dev` to create a local deployment. In another terminal, run `npm run dev`. The Convex CLI writes `PUBLIC_CONVEX_URL` into `.env.local`. Add `PUBLIC_DALEEL_STAGING_AGENT_ID` and `PUBLIC_DALEEL_SUPPLIER_ORIGIN` to set the starting route displayed by the workspace.

The Convex setup uses `npm run convex:sync` to copy the shared registry reader and wire protocol into the hosted project's module-resolution boundary. The registered functions still compile against the same Daleel source. Run `npm test`, `npm run check`, and `npx tsc --noEmit -p convex/tsconfig.json` before deploying.

Set these variables on the target Convex deployment. Queue and supplier wrapping keys are separately generated 32-byte base64url secrets.

| Variable | Purpose |
| --- | --- |
| `DALEEL_QUEUE_KEY` | Encrypt queued ticket bodies before storing them. |
| `DALEEL_STAGING_SUPPLIER_ORIGIN` | The hosted supplier's canonical Convex HTTP origin. |
| `DALEEL_STAGING_SUPPLIER_BEARER` | A dedicated random bearer for the supplier. |
| `DALEEL_SUPPLIER_ACCESS_TOKENS` | JSON mapping each enrolled HTTPS origin to the backend-only bearer. Include the staging supplier origin. |
| `DALEEL_STAGING_SUPPLIER_WRAP_KEY` | Encrypt hosted runtime key material, pending proofs, and the supplier inbox. |
| `DALEEL_STAGING_SUPPLIER_TOKEN_ID` | Optional pre-enrolled Testnet agent ID. |
| `DALEEL_STAGING_SUPPLIER_KEY` | Optional staging runtime signing JWK or array of JWKs for that token. |

To exercise both sides on the same local deployment, use `http://127.0.0.1:3211` for the supplier origin and set `DALEEL_ALLOW_LOOPBACK_TEST=1` there. Use HTTPS on cloud. The wallet uses its own signing keys and sends only public addresses and transaction requests to the workspace.

Build the frontend with `PUBLIC_CONVEX_URL` pointing to the staging dev deployment. It produces static files in `build/` for Vercel. To push the backend into a named Convex development deployment, select that target with a separate `--env-file` and run `npx convex dev --once --env-file .env.staging`. Confirm that the deployment printed by the CLI is the intended staging target.

Run `node scripts/smoke-live.mjs --help` for a real Testnet delivery check. Use fictitious support tickets throughout the public workspace.

The staging acceptance run observed Testnet agent **2063** transfer to a new owner and clear its old key. Both releases stayed held through the transfer and key attachment. The reviewer then approved the successor, the dispatcher released one ticket and verified receipt `0c40bea7-d542-4538-ab5a-b3b1afbbc91d`, and the second stayed queued. [Ownership transfer](https://ccdexplorer.io/testnet/transaction/b65b11960a14575a6d69fa85eae714e1f3d89e7ff67e78db1f0281742464c42e) · [Successor key attachment](https://ccdexplorer.io/testnet/transaction/ba1b38ad5e38bb201dbf2b8e3bcfb4b3e0d3bf6f1e74b32073f0f8c22758c721)
