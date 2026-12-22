---
type: change
---
Doctor and the Health page now show a `runtime claude-code` check that runs your configured Claude Code command and says whether it is installed, new enough and signed in; a signed-out Claude Code fails with `claude auth login` to run. `./zuke setup` offers that sign-in, and `klyro mcp --install` prints the `mcp add` line for your configured command. Your account details are never shown or kept.
