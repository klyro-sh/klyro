---
type: fix
---
A worker waiting on its PR's checks is told "the checks finished" once per finish of its head's checks. It is no longer told again when it records a second wait on the same unchanged head, or while a job re-run on that head is still pending.
