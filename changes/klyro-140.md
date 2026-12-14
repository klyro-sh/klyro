---
type: feature
---
Klyro can update itself. Turn on `updates.auto` (in a terminal, or in Settings with your passkey) and a job checks the branch your clone tracks every 30 minutes (`updates.intervalMinutes`); when it is behind, it runs the same update as `klyro update`, with no model. A commit that fails to build is not tried again, and repeated skips show under Needs you and in `klyro doctor`. It is off by default. This update adds the job, so it works after this update finishes.
