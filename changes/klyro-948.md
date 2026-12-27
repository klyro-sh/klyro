---
type: fix
---
When a Klyro process was killed while it held a lock, two commands started at nearly the same moment could both take that lock over and change the same file at once, so one change could be lost. Now only one of them takes it over and the other waits.
