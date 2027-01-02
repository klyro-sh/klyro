---
type: feature
---
A read-only helper, such as the code reviewer, can run on OpenCode with your own API key of Anthropic or OpenAI: bind it with `klyro config set sessions.agentRuntimes.<name> <id>`. It reads only its session's folder and writes nothing outside its own run. What it reads there, files with secrets included, goes to the provider, and each run costs money, so set a spending limit there. It needs ripgrep. No real OpenCode has run a helper yet.
