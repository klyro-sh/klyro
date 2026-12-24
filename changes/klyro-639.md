---
type: feature
---
Klyro can now connect its checks to a worker's session on Codex CLI: every tool call Codex reports is checked before it runs, a tool Klyro does not know is refused, and commands that need your sign-in, such as `gh pr view`, go through Klyro's own server. Workers still cannot run on Codex: that waits for a run with a real Codex.
