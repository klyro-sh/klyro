---
type: feature
---
When CI fails on `main` of the Klyro repository, Klyro now gives the failure to a triage session, whichever tracks are open. Before, it waited on one fixed track, and nobody saw it once that track was closed. This happens only on a machine whose owner may push to that repository, and only with `selfImprovement.fixes` set to `prs`. One failure gets at most 3 tries, and at most 3 sessions start for failures in a day. When nobody works on a failure, your Inbox says so and why. `klyro ticket text --trusted` prints only CI's failure reports and your own comments.
