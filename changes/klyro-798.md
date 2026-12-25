---
type: fix
---
A manager or the daily triage can now open a ticket whose title names one of your own commands, such as `klyro identity`: Klyro no longer refuses `klyro ticket add` and `klyro ticket issue` for it. The title must be in single quotes and the command must run on its own. Running one of your commands stays refused in every session.
