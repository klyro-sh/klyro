---
type: change
---
A worker now writes each command that runs outside its sandbox on its own, with plain arguments: no pipe, variable or second command, and single quotes around any text that needs them. This covers the `gh` commands as well as the `klyro` ones. When a worker writes one another way, the guard refuses it and its reason says how to write it. Managers and the daily triage are unchanged.
