---
type: feature
---
A worker can open its ticket's draft pull request with `klyro change open --title '<text>' --body-file <file>`. Klyro takes the ticket and branch from the session's record, checks the title and body first (no token, the right closing line, no other issue closed), and opens nothing when the ticket already has a pull request of yours. If GitHub's answer is lost, running the command again finds the pull request instead of making a second one. Workers can still use `gh pr create`.
