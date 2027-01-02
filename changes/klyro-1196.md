---
type: feature
---
A worker now finds out by itself which broker commands it can run.
`klyro worker secrets` lists them after its secrets: how to call each, what each argument takes, and the program with the arguments you signed, never a value.
The worker's start text points to that list also when its environment has broker commands alone.
You no longer need to name the command in the ticket.
When a worker asks for a new command, its manager checks the need first, and you add it on the Environments page.
