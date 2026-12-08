# Verify a canary before releasing a successor batch

Set `DALEEL_OPERATIONS_REQUIRE_VERIFIED_CANARY=1` on the Operations backend to require a single verified delivery before releasing a batch under a reviewed successor approval. The default is `0`. Jobs sent under the unchanged original enrollment retain their regular release rules. The [two-person policy](operations-two-person.md) can require that another named operator perform the release.

1. Review and approve the finalized successor binding, including a [new endpoint](operations-successor-endpoint.md) if applicable. Choose a low-risk test job as the first release under that approval. Use a supplier that supports [archived signed completion receipts](protocol.md#signed-completion-receipts).
2. Select exactly one queued or held job and use the regular release action. Daleel reserves the canary and claims the selected job together. Concurrent releases cannot select another job or send the same job again.
3. Confirm the signed receipt. A verified receipt for that release allows the operator to submit a separate release for more jobs. Held jobs remain in the buyer's queue until explicitly selected.

The console shows the current canary phase beside the delivery queue. Use **Open canary job** to review the selected attempt or import its signed receipt. The link opens that exact job even when the current queue filter or page excludes it.

An operator can explicitly retry the same canary if Daleel recorded a failure before the send and there is no durable delivery fence. For an uncertain send or unsigned reply, request the archived signed receipt and use the existing [offline import](operations.md#recovery-and-evidence). Import checks the original attempt and never sends the job again. A receipt from a prior approval or a manual completion record cannot satisfy the canary.

If the supplier never issued a signed receipt, keep wider release held. Follow the [pilot fallback](pilot.md#stop-or-exit-the-pilot) to continue eligible work in the staffed helpdesk. Confirm the uncertain job's downstream outcome before reassigning work. An approval that remains current keeps its selected job even if the operator closes it or manually records completion. Later approval still requires the regular fresh authority review and starts with a fresh canary. Pause, resume, restart, and repeated release requests do not reset a selection.

## Operator API

Use the existing `POST /v1/operations/action` with `type: "release"` and a one-element `jobIds` array until the canary verifies. In a snapshot, `route.successorCanary` carries `approvalEventId`, `phase`, and the selected `jobId` if one exists.

| Phase | Operator action |
| --- | --- |
| `awaiting_selection` | Select one queued job that has no prior delivery attempt. |
| `dispatching` | Wait for the existing canary attempt. |
| `retry_pre_send` | Retry only the same selected job after fixing the pre-send issue. |
| `awaiting_receipt` | Import the signed receipt for the existing attempt. |
| `verified` | Explicitly select and release more jobs under this approval. |
| `blocked` | Use the staffed fallback and review the supplier outcome with the reconciliation owner. |

Daleel keeps the approval correlation on the buyer, while the supplier continues to receive the existing proof challenge and encrypted payload. The backend checks the canary alongside the usual route, authority, and approval permissions. The local tests exercise named roles, concurrent releases, a pre-send retry, expiry and renewal, and a reply whose signature is recovered after a restart.

```powershell
npm run build
node --test test/operations-canary.test.mjs
```
