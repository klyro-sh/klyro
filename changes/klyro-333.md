---
type: feature
---
`klyro secret audit` shows what workers did with your secrets: each run of a broker command, with when it started, the names of its secrets, the ticket, the session and how it ended. `--secret <name>` and `--since 7d` narrow the list. A broker command now starts only once its run is recorded. The log holds no value, argument or output, no session can read or change it, and it is kept small. Uses through the egress proxy are not in it yet.
