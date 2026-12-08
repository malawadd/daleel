# Verify signed handover evidence

Request the signed JSON export and get the deployment signing fingerprint through an independent trusted channel. Open `/verify` on the Daleel console to check the signature and review the redacted report locally. The browser uses the fingerprint to authenticate the signing key and can check a file after the page is loaded offline.

The command-line verifier can also read the approved and previous binding checkpoints from the pinned Concordium Testnet deployment.

```powershell
npm run operations:evidence -- ./daleel-handover.json --fingerprint sha256:<fingerprint> --check-testnet
```

This checks the signature before making a network request. It then corroborates the reported owner, active runtime key, and exact finalized block at each included checkpoint. It reads records using the report’s public agent token and block coordinates. The signed report is read locally. If the node cannot read the checkpoints or their ownership and keys differ, the command exits with an error.

Use `verifyHandoverEvidenceOnTestnet(envelope, { expectedFingerprint })` from `@malawadd/daleel` to integrate the same check. The SDK can also take an independently configured `ConcordiumTestnetReader`. For signature and format verification alone, omit `--check-testnet`, call `verifyHandoverEvidence` in Node, or import `verifyHandoverEvidenceWeb` from `@malawadd/daleel/evidence-web`.

The read-only check corroborates owner and key state at the named blocks. The customer's signature covers their approval, observed history identifiers, and redacted operational events. Check the underlying supplier receipt separately if you need execution proof. [Handover export](operations.md#recovery-and-evidence) · [Supplier receipt protocol](protocol.md#signed-completion-receipts)
