---
type: feature
---
When GitHub gives the macOS check on a repo's default branch no runner, the clerk now re-runs it until it gets one, up to 40 attempts. It looks only at the newest commit, which holds every earlier merge. Klyro's own CI no longer misses another job's real failure in a run whose macOS job got no runner.
