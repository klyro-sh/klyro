---
type: feature
---
A worker stuck on a server error, overload or rate limit after its three automatic retries is now restarted once with its own conversation, keeping its worktree and branch. If it stalls again on the same errors, or after too many restarts, it shows under Needs you. `watchdog.autoFix` turns it off.
