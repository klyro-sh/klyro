---
type: fix
---
Two changes made at the same moment in the web app no longer wait on each other's lock to reach the activity log, and two tests that failed at random on a busy machine, one of them often under `klyro prove`, now pass there.
