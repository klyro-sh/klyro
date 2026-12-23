---
type: feature
---
Waiting workers no longer stop your other tracks. `maxWorkingSessions` now counts only workers that run: one whose turn ended 2 minutes ago sleeps, and the next ready ticket gets its place. A worker can also sleep until another ticket is done, and the clerk wakes it then. At most twice the limit sleep this way, so up to three times the limit can be open. If several wake at once, more than the limit run for a while, and nothing new starts until there is room.
