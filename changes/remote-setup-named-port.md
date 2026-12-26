---
type: fix
---
`klyro remote setup --https-port <port>` now moves Klyro's route to the port you name; it used to keep the old one and ignore yours. After you change `remote.port`, `klyro remote setup` points Klyro's own route at the new port and keeps its Tailscale address, so your devices stay registered. It used to move to another HTTPS port or refuse. A route Klyro did not add, or one that was changed since, is still never removed or replaced.
