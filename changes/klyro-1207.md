---
type: feature
---
When you add a secret that a worker asked for, Klyro's clerk now restarts that worker with its conversation, and it goes on with the secret. The track's manager no longer does this by hand. A worker that still works, runs something in the background or has text typed in its prompt is not stopped: the clerk waits for it. When the restart fails, the manager is told why, once. The answer "decline" works as before.
