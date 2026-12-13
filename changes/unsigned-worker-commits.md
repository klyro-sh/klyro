---
type: fix
---
If your git config signs commits, workers no longer guess what to do when the sandbox hides your key: some committed unsigned, others stopped. The manager now asks you once per track whether its workers may make unsigned commits on their own branches, and no worker turns signing off without your answer.
