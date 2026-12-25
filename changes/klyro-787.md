---
type: change
---
A new worker reads a pull request's text and a failed CI job's log through Klyro's own commands, and no `gh` command runs outside its sandbox any more. A `gh` command that a repository's guide names therefore has no sign-in in a worker: it runs the Klyro command instead, or asks its manager when there is none. To change a part of its pull request's text, a worker saves it to a file with the new `klyro change view --save-body`. A worker that is already running keeps what it could do.
