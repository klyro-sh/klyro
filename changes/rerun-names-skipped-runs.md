---
type: fix
---
When a pull request's AI review fails to run, `klyro change rerun` no longer says that no run failed. It names the failed run, says why it does not re-run it, and tells the worker what to do instead. What it re-runs stays the same.
