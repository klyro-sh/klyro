---
type: change
---
Sessions can no longer read or change OpenCode's sign-ins and settings: `~/.local/share/opencode`, `~/.local/state/opencode`, `~/.config/opencode` and `~/.local/share/opentunnel`. An `opencode` command that a session starts can therefore no longer use them. OpenCode works as before when you run it yourself. If you moved these folders with an XDG variable, only Klyro's guard covers them, and only the database, `auth.json` and `service.json`.
