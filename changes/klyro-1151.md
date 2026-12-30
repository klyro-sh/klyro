---
type: change
---
A stored secret whose variable is `DENO_CERT` no longer counts: give it another variable and sign it again. Klyro needs that name, since the tools of a worker that gets secrets will trust the certificate of its session through it and seven others, such as `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`. Nothing else changes for you yet: no session gets a secret until a later update.
