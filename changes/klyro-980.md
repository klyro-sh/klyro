---
type: feature
---
A `codex` runtime can use a model server on your own machine, such as Ollama, with no OpenAI sign-in: set its `localModel` (address, model and context size). The blind pick and the read-only helpers you put on that runtime then send prompts and code to that address. Nobody has tried it with a real Codex or server, and a small model's review is a second opinion, not the only one. No session runs on it, and nothing changes without the setting. The README now names OpenCode as planned, not Gemini. An older Klyro refuses a config with `localModel`: remove it before you go back to one.
