---
type: fix
---
Checking tickets for overlapping files uses far less of your GitHub API limit. `klyro overlaps` and the runner now read many tickets in one request instead of several requests per ticket, so busy tracks no longer use up the hourly limit and pause Klyro's other work.
