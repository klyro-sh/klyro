---
type: feature
---
Repo memory now counts how often each fact is looked up: a `klyro recall` with search words raises the count of every live fact it prints. Recalls without words or with `--all`, and recalls from sandboxed workers, count nothing, and `recall`'s output is unchanged; `--json` shows the count.
