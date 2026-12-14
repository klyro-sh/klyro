---
type: feature
---
A wrong or stale repo fact can now be retired: `klyro forget <owner/repo> <id> --reason '<why>'`. `klyro recall` stops listing it, and `klyro recall --all` shows it with when, by whom and why. The fact stays in the file as the record; to bring it back, delete its `retired` key by hand.
