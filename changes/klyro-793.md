---
type: fix
---
A triage session that has finished no longer blocks every later triage. When the next one is due, Klyro stops the old session once its last turn ended at least an hour ago and nothing in it is still open, then starts the new one; its folder stays. A triage still at work, or one with a line you typed and did not send, is never stopped. When a session has held a due triage back for more than a day, `klyro doctor` and System > Health say why and give the command that ends it.
