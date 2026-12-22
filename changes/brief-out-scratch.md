---
type: fix
---
A worker can now hand its brief to the reviewer helpers without copying it by hand: `klyro brief show <ticket> --save` writes the brief to a file of the session's own and prints its path. The worker playbook also keeps each worker's quality-gate files in a folder of its own session, so two workers no longer overwrite each other's diff.
