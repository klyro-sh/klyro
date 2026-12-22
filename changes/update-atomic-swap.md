---
type: fix
---
A `klyro` command that starts while an update swaps in the new version no longer fails with "Cannot find module" or "Cannot find package": it waits for the swap to finish and runs again on the new version.
