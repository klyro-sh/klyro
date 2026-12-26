---
type: fix
---
Starting a worker on a busy machine no longer fails because git took over 30 seconds to write the ticket's worktree. Klyro now waits up to 5 minutes for it.
