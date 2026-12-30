---
type: feature
---
OpenCode can now answer the decision inbox's blind pick with your own API key of Anthropic or OpenAI. Klyro keeps the key in its secret store and runs OpenCode without tools in a sandbox that never gets the key. Each blind pick is billed to that key, so set a limit at the provider. It needs OpenCode 2.6.7 or newer, below 3.0.0, and no real OpenCode has run it yet. Nothing changes until you add the runtime in a terminal; docs/runtimes/opencode.md says how.
