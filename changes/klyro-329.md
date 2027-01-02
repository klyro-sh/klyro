---
type: feature
---
A worker can run a broker command: a program you signed on the Environments page, such as a database client, that Klyro starts outside the sandbox with a stored secret in its environment.
The worker runs `klyro worker run <name>` with the arguments you left open, and sees the output without the secret.
Klyro refuses it when the program, or a file an argument names by its full path, is where a worker can write.
Klyro does not list the commands for a worker yet, so name the command and its arguments in the ticket.
