---
type: fix
---
A worker whose pull request has merged is now stopped by itself, so the next ready ticket can start. Before, finished workers kept running and filled every worker slot until you or a manager stopped them. A worker in the middle of a turn is left to finish it first. Its worktree is removed later by the janitor, and only when nothing in it would be lost.
