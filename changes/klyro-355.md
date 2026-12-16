---
type: feature
---
When GitHub never gives the `Full check (macos-latest)` job a runner and cancels it, the clerk now re-runs it by itself, once per PR head, so the PR is not left red until you re-run it. If it is lost a second time on the same head, the track's manager gets a `ci-failed` event that says so, with links to the run and the job.
