---
type: fix
---
A PR whose AI review run was cancelled by a newer run of the same job, or by a review command whose bot then reviewed the same head, no longer reads as failed CI. The clerk sends no `ci-failed` for it and can merge it once everything else is green and approved. A cancelled CI job that nothing took over, such as a macOS job with no runner, still counts as a failure.
