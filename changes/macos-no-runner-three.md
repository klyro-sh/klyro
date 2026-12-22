---
type: change
---
When GitHub gives a PR's macOS check no runner, the clerk now re-runs it up to three times on the same commit instead of once. If the third re-run gets no runner either, the manager gets one plain message that GitHub had no runner for the macOS check.
