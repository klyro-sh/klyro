---
type: fix
---
A worker that ended its turn while a background command still runs (such as `klyro prove` or `klyro worker wait-review`) is no longer nudged, reported as idle to its manager, or treated as stalled. Claude Code wakes it when the command ends. A command started more than 3 hours ago no longer counts.
