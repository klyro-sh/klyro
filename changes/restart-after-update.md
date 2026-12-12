---
type: fix
---
The portal comes back after an update on a Mac. Klyro asked macOS to start the new server before the old one had finished stopping; macOS refused ("Bootstrap failed: 5: Input/output error") and the portal stayed off until `klyro install` was run by hand. `klyro install` and `klyro update` now wait for the old server to stop, and try a refused start again.
