# Linear tickets

The ticket is a Linear issue and the PR is on its mapped GitHub repository. Follow the playbook with these changes. `APP-42` stands for your ticket's id: the last part of `KLYRO_REF`, after the last colon.

- Read the ticket with `klyro brief show <ticket>`, and the issue's text and comments with `klyro worker issue`. If you need more than they say, ask the manager with `klyro worker ask`.
- To check that nobody else is on it, run `klyro change list <ticket>`.
- Wherever the playbook or the rules say `Closes <owner/repo>#<n>`, write `Fixes APP-42` on its own line of the PR body. Linear links the PR through it, and Klyro reads it from the body: without it the PR does not close the ticket, and the clerk does not follow or merge it.
- Close no other issue, in Linear or on GitHub, and keep other Linear ids out of the title, the body and the branch name. Linear links the PR to each issue it finds, and the clerk refuses a PR linked to two. "Part of APP-42" and "Refs APP-42" only mention the ticket; they do not close it. "Does not fix APP-43" closes APP-43: negation is not read.
- Before you mark the PR ready, and after each edit of its title or body, run `klyro change list <ticket>`. It must name your PR. Linear's GitHub integration can take a minute. If it still names no PR, check the `Fixes` line; if that is right, ask the manager with `klyro worker ask` to check the integration. If it says why a PR is refused, fix that.
- In a findings file, a deferred finding's `issue` is the follow-up's Linear id in quotes, as in `"issue": "APP-43"`. Its title and reason hold no closing or linking word, such as "fix" or "part of", before that id: `klyro check report` writes them into the PR body, where Linear would link the PR to that issue.
