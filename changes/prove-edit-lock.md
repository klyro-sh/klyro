---
type: fix
---
While `klyro prove` runs in a worker's worktree, the worker can no longer edit files there or commit, check out or stash: it is told to wait for prove to finish, or to run `klyro prove --restore` after a stopped run. Before, a commit made during prove could be overwritten by prove's restore or record the reverted files.
