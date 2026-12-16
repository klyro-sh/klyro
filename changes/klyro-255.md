---
type: change
---
Claude Code's settings moved under runtimes.claude-code (command, permissionMode, plugin), and each session role and the blind pick can name a runtime, with defaultRuntime for the rest. Your config keeps working: sessions.claude, sessions.permissionMode and sessions.plugin are still read, but klyro config set now refuses them and names the new key. Changing any runtime key on the page needs your passkey.
