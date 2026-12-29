---
type: change
security: true
---
Every session is now kept from reading the files that hold other sessions' egress proxy tokens, also in the folder `CLAUDE_CONFIG_DIR` names, and from changing the proxy's certificate files. Through the proxy a worker reaches no port from 26000 to 26999 of this machine, even when `sessions.network.allow` names it, so a server of yours there needs another port. The rules change every session's settings: a session started before the update is started again rather than restored.
