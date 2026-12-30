---
type: feature
---
A worker with an environment now learns which secrets it has: each has a variable with a placeholder in the worker's shell, and `klyro worker secrets` lists the names, headers and hosts, never a value. Workers send a placeholder as it is, and ask their manager when a secret is missing or refused. More variable names are refused for a secret, those a shell keeps for itself, such as `UID` or `SECONDS`: an entry you already signed with one no longer counts, so sign it again with another variable. Nothing changes for you if no environment is bound to a track or repo.
