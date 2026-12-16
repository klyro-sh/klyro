---
type: change
---
Sessions no longer poll GitHub by hand: the guard refuses a gh call in a shell loop and a check watch faster than once a minute, and `klyro worker wait-review` reads every minute, then every 2 minutes after 10 minutes, instead of every 30 seconds. Your GitHub API budget lasts longer.
