---
type: change
---
When a session cannot be started again because its runtime is gone from the config or could not prepare it, the restore and the stall watchdog now say so, and no longer that tmux failed. The groundwork for workers on Codex CLI goes on: Klyro refuses a message Codex would run as a command, and tells you when such a session stopped at its usage limit or lost its sign-in. No session runs on Codex yet.
