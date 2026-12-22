---
type: change
---
The guard now refuses a very long shell command in a Klyro session, because it is hard to review: over 8,000 characters without the file text of a heredoc, or over 64,000 in all. The session is told to write the long text to a file and run a short command that uses it. Everyday commands, and files written with a heredoc, work as before.
