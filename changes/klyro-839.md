---
type: change
---
Groundwork for the proxy that will carry the network of sessions with secrets: `klyro egress serve` runs it for every session that has a proxy file, opens and closes its port as the file comes and goes, and logs what it refused without any token. No job runs it and no session uses it yet, so your sessions reach the network as before.
