---
type: fix
---
Managers now add a ticket's "blocked by" dependencies before they mark it ready, so the runner no longer starts a ticket before the ticket it waits on exists.
