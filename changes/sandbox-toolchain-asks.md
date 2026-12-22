---
type: change
---
When a worker's sandbox blocks a build from getting its toolchain (a download host not on `sessions.network.allow`, a read-only toolchain cache, or a `git clone`, which Claude Code's sandbox always refuses), the worker now asks its manager, and the manager asks you in one decision naming each host and folder, instead of the worker trying workarounds.
