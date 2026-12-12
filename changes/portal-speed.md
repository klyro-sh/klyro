---
type: fix
---
The portal loads quickly on a busy Mac. Klyro ran its jobs at macOS's background priority, which starves them when the Mac is under load: a page could take ten seconds or more. The portal and the other jobs now run at normal priority, and so do updates started from the page and any sessions the runner starts. During an update, the Updates page also says when it has stopped waiting and is switching versions.
