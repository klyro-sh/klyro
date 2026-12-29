---
type: feature
---
A worker can run on a model server on your own machine, such as Ollama, through a `codex` runtime with `localModel`, with no OpenAI sign-in. It is a preview nobody has tried with a real Codex or server, and it is off by default: `sessions.worker.allowPreviewRuntime` allows it. Before a worker starts, Klyro checks that the model calls Klyro's tool. The manager and the triage cannot run on it. Nothing changes without `localModel`. The Codex page in the docs has the steps and says what still leaves your machine.
