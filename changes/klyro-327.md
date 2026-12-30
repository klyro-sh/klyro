---
type: feature
---
A worker on Claude Code can use the secrets of an environment without seeing them: bind the environment to its track or repo on the Environments page and turn on `sessions.network.egressProxy`. Klyro does not tell the worker which secrets it has yet. While a session has secrets, no worker starts whose network does not go through Klyro's proxy, and the other way round the worker starts without secrets and Klyro says why. Nothing changes for you if no environment is bound to a track or repo.
