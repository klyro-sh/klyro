---
type: change
---
On a track with the quality gate on, a PR now merges only once its `klyro/proof` status passed (proved or skipped). Open PRs wait until their worker proves and reports the head. On Klyro's own repo, a PR whose merge base is older than #109 still proves with `./zuke test` and ends `Head failed`: rebase it on main, then run `klyro prove` and `klyro check report --kind proof`.
