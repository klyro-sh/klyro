---
type: fix
---
The `disk` health check no longer calls every kept worktree "work not on GitHub". It counts worktrees kept only for ignored files apart and names the folders that keep them, so you know which to add to `janitor.disposableIgnored`. The janitor now treats a `.zuke` cache folder as disposable by default.
