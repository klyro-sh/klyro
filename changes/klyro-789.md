---
type: feature
---
The daily triage now opens its issues about Klyro with `klyro ticket issue`, not with `gh`. The issue always goes to the repo in `selfImprovement.repo`, on no track and with no label. Text that looks like a token, a protected file and a file outside the triage's folder are refused, and running the same command again within a day names the open issue instead of opening a second one. You can run the command yourself too; managers and workers cannot.
