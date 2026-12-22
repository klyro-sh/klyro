---
type: feature
---
Before it starts or restores a session, Klyro now checks that the role's AI runtime can enforce what the role needs: the guard, the credential deny rules and, for a worker, the OS sandbox. If something is missing, the session does not start, and the message names the role, the runtime and what it lacks. Claude Code, the only runtime today, has all of them, so nothing changes for your current sessions.
