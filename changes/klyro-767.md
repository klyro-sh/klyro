---
type: feature
---
`klyro brief checkout <ticket>` makes a fresh shallow checkout of the default branch of a ticket's repo in a new folder, `code-<id>` (such as `code-123`, or `code-APP-123` for a Linear ticket), and prints the folder, the branch and the commit. Managers use it in place of `gh repo clone` to check a brief's facts. A symlink in the repo becomes a plain file there, so nothing in a checkout leads to a file outside it.
