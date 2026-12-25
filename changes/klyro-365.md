---
type: change
---
Workers and managers now use Klyro's own commands for pull requests, reviews, checks and issues instead of the GitHub CLI. A new worker can make only two `gh` calls with your sign-in: `gh pr view`, to read a PR's body, and `gh run view`, to read a failed job's log. The other `gh pr`, `gh issue` and `gh run` calls, `gh repo view` and `gh api` no longer run outside its sandbox, so they have no sign-in. Workers that are already running finish as before.
