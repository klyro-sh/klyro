---
type: feature
---
New `klyro prove`: a worker can show that a PR's tests depend on its change. It runs the repo's test command at the PR's head, then again with the PR's non-test files put back to the base, where it must fail. The command comes from `.klyro/proof.json` in the repo. The result is not yet recorded on the PR.
