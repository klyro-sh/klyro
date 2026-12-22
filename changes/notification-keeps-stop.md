---
type: fix
---
A worker that ended its turn no longer shows as working, then quiet, when Claude Code sends a notification that asks for nothing (such as a sign-in notice) after the turn ended. The manager no longer gets a `worker-quiet` event for it.
