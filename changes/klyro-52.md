---
type: feature
---
After a reboot or a tmux crash, the runner job now starts your managers and workers again, each resuming its own conversation with the settings it started with. A session it cannot restore safely stays listed and is named with the reason; `klyro session restore --dry-run` shows what it would do.
