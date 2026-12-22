---
type: fix
---
The manager and brief playbooks now tell managers to add a ticket's "blocked by" dependencies before they mark it ready. The runner claims a ready ticket that has no open blocker, so a dependency added later came too late.
