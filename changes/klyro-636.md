---
type: change
---
A session that was started before this update cannot be restored afterwards: start it again, since the settings of every session change. The reason is a step towards running sessions on Codex CLI, which still runs none. They will get a folder of their own, `codex-home` in Klyro's state folder, with their own sign-in, so your Codex hooks, servers and sign-in stay out of them. No session may read that sign-in or change that folder. Klyro no longer looks at the session files in your own Codex folder.
