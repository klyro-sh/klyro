---
type: fix
---
The `klyro` command keeps working after `klyro update`: before, it failed with "permission denied" because the new build lost its execute bit. `klyro doctor` now warns when it is missing and shows the `chmod +x` command that fixes it.
