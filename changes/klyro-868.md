---
type: feature
---
`klyro linear key set` stores your Linear API key, so you no longer write `linear.key` by hand. It asks without showing what you type, or reads standard input. `klyro linear key status` says whether a usable key is set, and `klyro linear key remove` removes it, asking first while Linear is your tracker. The value is never shown again. Only you can run these, never a Klyro session. The file stays where it was, so a key you already have keeps working.
