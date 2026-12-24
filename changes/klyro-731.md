---
type: feature
---
A change you make by typing a `klyro` command in a terminal, such as `klyro ticket status`, `klyro session stop` or `klyro away on`, now leaves a line in `activity-log.jsonl`, as a change in the web app does. The line says which command it was, what it was done to and whether it worked, never a value, a message or a reason. Commands that sessions and scheduled jobs run, commands that only read, and commands from a script with no terminal leave no line.
