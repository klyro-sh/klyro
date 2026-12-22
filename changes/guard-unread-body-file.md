---
type: fix
---
When a worker posts a PR comment whose body the guard cannot read yet (a file written in the same command, or piped text), the refusal now says to write the file first and post it in its own command, instead of wrongly saying workers post only through `klyro worker report`. Contesting a review finding by PR comment, as the worker playbook says, works again.
