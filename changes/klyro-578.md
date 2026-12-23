---
type: feature
---
A read-only helper, such as the code reviewer, can now run on Codex CLI: set `sessions.agentRuntimes.klyro-code-reviewer` to your Codex runtime. Codex's sandbox keeps it to the session's folder, without writes or network, and Klyro checks that before every run. The code and briefs it reads go to your Codex provider. Managers, workers and the triage still need Claude Code.
