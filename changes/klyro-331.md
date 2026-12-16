---
type: feature
---
When your GitHub token's GraphQL or core budget drops below 20% (setting `github.budgetGuardPercent`; 0 turns it off), Klyro slows down until the budget resets: the runner skips its reads, the clerk reads only tickets with an open PR but still merges, `klyro worker wait-review` sleeps until the reset, and sessions' `gh` reads are refused while their pushes and PR updates still run.
