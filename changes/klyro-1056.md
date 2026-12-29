---
type: feature
---
An environment can now hold broker commands: a program with exact arguments that Klyro will later run for a worker with a stored secret, once your passkey signed it. Nothing runs one yet, and no page signs one yet. `klyro env show` lists an environment's commands, `klyro env rm <name> --command <command>` removes one, and removing a secret names the commands that still use it.
