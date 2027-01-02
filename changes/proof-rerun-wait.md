---
type: fix
---
A worker that waits for a proof job to run again is now told when the job ends. Before, the failed `klyro/proof` result on the same commit hid that the job was running, so the worker sat idle until its manager noticed.
