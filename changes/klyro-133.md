---
type: feature
---
A daily repo memory digest: once a day (from `memoryDigest.at`, default 09:00), the hourly job writes `reports/memory-<date>.md` listing, per repo with enough activity (`memoryDigest.minActivity`, default 3), the facts added and retired since its last digest and its most recalled facts. No model runs. Run it now with `klyro memory-digest`; turn it off with `klyro config set memoryDigest.enabled false`.
