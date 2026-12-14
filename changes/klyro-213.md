---
type: fix
---
A new change request, a new review thread, or a reopened one on a pull request whose head did not change now wakes the worker again, and restarts the wait before the manager hears the PR is stuck in review. Before reverting this update, remove the `reviewSeen` key from `clerk.json`, or the older clerk starts from an empty state.
