---
type: feature
---
Klyro's egress proxy can now take a session's secrets from your environments and the secret store: it checks at each request that you still allow the secret, never keeps a value, and logs which secret was used or misused and on which host. Nothing changes for you yet: no session gets a secret until a later update.
