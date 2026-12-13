---
type: fix
---
The janitor no longer removes the worktree or Docker containers of a worker that waits to be restored after a reboot, so the restore can still start it. `klyro doctor` and the Health page now have a `sessions` check that lists the sessions the last restore could not start, and why.
