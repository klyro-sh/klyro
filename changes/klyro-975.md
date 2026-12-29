---
type: feature
---
Klyro's egress proxy can now put a secret into a worker's HTTPS request on its way out, so that a worker can use an API key it never sees: only in the secret's own header, only for its hosts, and only once the host's certificate is verified. Nothing changes for you yet: no session gives the proxy a secret until a later update.
