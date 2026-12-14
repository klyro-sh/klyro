---
type: feature
---
A brief may now carry `risk: medium` or `risk: high`. The code review gate then needs a `## Rollback` section in the PR body, and the merge question names the risk, or says `risk unknown`. `klyro check report --kind review` now refuses, for every ticket, a brief that cannot be read or that someone other than you last edited, including a brief someone else removed or an issue someone else opened with no brief.
