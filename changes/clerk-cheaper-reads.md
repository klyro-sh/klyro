---
type: fix
---
The clerk uses far less of your GitHub API limit. For each ticket it now lists the pull requests first and reads reviews and checks only for the open ones, so a ticket with no pull request costs 1 point instead of 12. `klyro check report` and `klyro worker wait-review` save the same way. What gets merged, and when, is unchanged.
