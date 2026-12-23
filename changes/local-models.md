---
type: feature
---
Send one-shot prompts to a model on your own machine. Add a `local-pi` runtime for Rec with Flint, or for a server such as Ollama or LM Studio, then pipe a prompt to `klyro local-ask <id>`; it prints the reply and its token use, and nothing is billed. The decision inbox's blind pick can use it too. `klyro doctor` shows whether the server is ready and which Pi version it found. Sessions still run on Claude Code only.
