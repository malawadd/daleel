# Check a supplier before enrollment

Use the readiness probe with a private [Operations supplier offer](operations.md#connect-a-real-testnet-supplier). It checks that the offer’s original enrollment matches finalized Concordium Testnet history and that the HTTPS endpoint controls the corresponding Ed25519 runtime key. Use the supplier origin you have approved independently of the offer and the tenant identifier agreed with the supplier.

```powershell
npm run build
node scripts/operations-probe.mjs --offer .daleel-private/connection-offer.json `
  --tenant support-team --trusted-origin https://supplier.example.com
```

Enter the exact HTTPS origin, including a non-default port where applicable. Share the offer through a private channel because it contains the supplier’s bearer token. Keep the JSON report internal if the tenant or route names are sensitive.

The probe uses an in-memory authorization ledger. It sends only the existing short-lived proof challenge, verifies the supplier’s signed response and rechecks finalized authority before reporting `ready`. The report includes the tenant, route, action, origin, chain, token, public owner and runtime key, and the checked block. A proof acknowledgement covers that specific scope and checkpoint. Connecting the route and releasing a queued job each use their own authority checks. [Supplier proof protocol](protocol.md)

| Result | Next action |
| --- | --- |
| `ready` with `proof: verified` | Review the scope and proceed with Operations enrollment when appropriate. |
| `CHAIN_HISTORY_CATCHING_UP` | The report gives the verified checkpoint and the observed target. Ask the supplier to agree a fresh, verified enrollment with you or continue reconciliation with a persistent authority ledger. The standalone probe reads one 32-block segment and starts from the offer again on each run. |
| `ENROLLMENT_UNVERIFIED` | Compare the proposed enrollment with the finalized Testnet chain and the supplier’s route configuration. |
| `OWNER_CHANGED`, `BINDING_CHANGED`, or `AUTHORITY_CHANGED` | Review the change with the supplier and obtain an offer for the intended enrollment. |
| `SUPPLIER_PROOF_UNVERIFIED` | Check the endpoint, tenant, bearer token, and attached runtime key with the supplier. |

A held check exits with code 1 and prints a JSON result. Configuration errors also exit with code 1 and print a short error. The report keeps out the offer bearer, raw proof, and job content. A successful check exits with code 0.
