---
type: change
---
A worker now names its branch when it opens a pull request: `gh pr create --head <branch> …`. Before, `gh` worked out the branch from the state of the worktree; a worker always knows its branch, so `gh` now depends on less of what is in there. The guard refuses a worker's call without it and shows how to write it. Sessions that already run get the rule with the update.
