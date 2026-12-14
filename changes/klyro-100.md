---
type: fix
---
The Bash guard now checks the commands inside `$(…)`, backticks, `<(…)` and `>(…)`, quoted or nested, and inside unquoted heredoc bodies, under the same rules. A call whose substitutions it cannot read to their end, or that nests them more than 8 deep, is refused with a message that says how to write it instead.
