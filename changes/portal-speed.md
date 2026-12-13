---
type: fix
---
The portal loads quickly on a busy Mac. Klyro ran its jobs at macOS's background priority, which starves them when the Mac is under load: a page could take ten seconds or more. The portal now runs at interactive priority, like an app you are using, and so do updates started from the page. The other jobs run at standard priority. During an update, the Updates page also says when it has stopped waiting and is switching versions.
