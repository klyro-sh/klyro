---
type: change
---
Klyro's CI workflows were audited: no job that holds a secret runs a pull request's code. The test suite now checks every workflow for actions pinned to a commit and for least-privilege permissions, and the CI job declares its own read-only token.
