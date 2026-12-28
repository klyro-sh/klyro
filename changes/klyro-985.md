---
type: feature
---
A stored secret no longer gets into Klyro's own records through a session. When a worker or manager hands Klyro a text that holds one, such as a question, a decision, a finding or a friction entry, the command refuses it and names the secret, never its value. `klyro session peek` and "Show the last lines" in the web app leave out the lines that hold one. If the secret store cannot be read, these commands still work and say that the text was not checked.
