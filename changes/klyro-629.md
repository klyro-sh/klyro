---
type: feature
---
Klyro has a new internal server, `klyro outside-commands`, that will let a worker on Codex push, read its pull request and report its checks without opening its sandbox. It runs only the commands a worker on Claude Code may already run outside the sandbox, after the same checks. Nothing uses it yet: workers still run on Claude Code only, and you have nothing to set.
