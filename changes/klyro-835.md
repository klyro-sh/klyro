---
type: feature
---
A worker on Codex CLI, still a preview, now gets its task only after Klyro's hooks answered: at each start Klyro asks it for one harmless command that the hook must refuse. When the command runs anyway, or no answer comes in 20 minutes, Klyro ends the session, `klyro session list` shows why, and the ticket's manager tells you. The check covers one command at that start, not every tool or a later call, and no real Codex has run it. Workers on Claude Code start as before.
