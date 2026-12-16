---
type: feature
---
Workers no longer sit idle waiting on something nobody tells them about. A worker records what it waits on (its PR's checks, its review or a compaction) with `klyro worker waiting`, and Klyro types one line telling it to carry on when that happens. A worker idle with no recorded wait gets one nudge before its manager hears about it, which can delay the manager's idle event by one clerk run.
