---
type: fix
---
A Claude Code prompt suggestion drawn in grey, such as `/compact`, no longer reads as text typed and not sent: the stall watchdog stops raising it and `klyro session peek` leaves it out. Sessions now carry on when a hook asks for `/compact` instead of waiting for you; Claude Code compacts on its own.
