# Two-person supplier handover

A buyer can require one named human to approve a reviewed supplier binding and a different named human to release work under that approval. Daleel checks both identities at the Operations API. An administrator with both permissions follows the same check. Releases under the unchanged enrollment binding retain their regular permissions.

## Configure

Set `DALEEL_OPERATIONS_REQUIRE_DISTINCT_RELEASER=1` on the Operations backend and set `DALEEL_OPERATIONS_OPERATORS_FILE` to a private [named operator configuration](operations-operators.md). The default is `0`. Startup requires at least one operator with `approve` permission and a different operator with `release` permission. For example, a `reviewer` can approve and a `dispatcher` can release, or two named administrators can divide the actions. An administrator and a review-only teammate can also use the policy if the teammate approves and the administrator releases.

Assign one person per operator ID and keep each person's ID stable when rotating their bearer. For a private team console, map each person's verified identity to their own Operations credential through the [OIDC proxy](operations-oidc.md). Avoid mapping multiple credentials to the same person or sharing bearers. Daleel compares the authenticated operator IDs it receives from the buyer's deployment.

## Run a handover

1. A reviewer inspects the latest finalized authority. They approve that exact review after the successor proves control of the attached runtime key. Daleel saves the named approver with the review and approved binding.
2. A different operator with release permission selects work to release. This applies to held work and new work sent under the reviewed successor approval. Daleel still checks that the approval and finalized binding are current for each dispatch.
3. Inspect the route audit to see the approver on `successor_approved` and the releasing operator on the resulting job events. Token rotation and service restarts preserve those identities and the separation check.

`SECOND_OPERATOR_REQUIRED` is an HTTP `403` when the named approver tries to release work or when nobody else in the configured roster can release an approval they are about to make. A release rejected by this check leaves the job unchanged and makes no chain or supplier request. If a previously recorded approver is now the only operator with release permission, provision another named releaser before sending the work.

`NAMED_HANDOVER_APPROVAL_REQUIRED` is an HTTP `403` for release under an older approval without authenticated named attribution. Inspect the route and approve the current binding again as a named reviewer, then release with a separate named operator. The same migration applies to previously shared-token approvals and approvals recorded before named attribution was available. Existing delivery results and receipt reconciliation remain available.
