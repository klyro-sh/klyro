---
type: fix
---
When semgrep cannot parse one file of a pull request, `klyro check scan` keeps what it found in the other files. The file it could not read becomes one high finding that the worker has to settle by reading the changes itself. Before, the whole semgrep result was thrown away.
