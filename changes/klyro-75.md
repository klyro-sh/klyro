---
type: change
---
A ticket whose brief says `size: small` now starts its worker on `sessions.worker.small`'s model and effort, when the runner starts it and you were the last to edit the issue. Set them with `klyro config set sessions.worker.small.model <model>` and `sessions.worker.small.effort <level>`; each left unset uses the worker's own. Workers you start by hand are unchanged.
