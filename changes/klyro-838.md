---
type: feature
---
A new setting, `sessions.network.egressProxy`, sends the network of your workers' sandboxed commands through Klyro's own proxy. It is off, and while it is off nothing changes. The proxy allows the same hosts as before and adds no secret yet; later updates need it for that. To use it, turn it on while no worker runs, then run `klyro install`, which schedules the proxy as a job of its own.
