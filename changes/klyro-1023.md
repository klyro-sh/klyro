---
type: feature
---
New, and off by default: the lookout. When a signal on System > Health is new or got worse, Klyro can ask a model once for the likely cause and one next step. For now it keeps the answer, and the hourly `klyro daily` prints how many signals it explained; System > Health shows it in a later update. It has no tools, and nothing acts on what it says. Turn it on with `klyro config set lookout.enabled true` or in Settings > Housekeeping. It spends tokens on the blind pick's runtime, at most 4 asks in 24 hours.
