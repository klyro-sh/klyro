---
type: fix
---
Klyro now also asks you about an AI review finding the reviewer keeps after the worker contested it when the reviewer only commented on the newest commit, or recorded its ruling only in its summary comment. Before, such a pull request stayed blocked and nobody told you. The question says what Klyro checked: the reviewer's newest summary comment keeps the finding, and it is newer than the contest and the newest commit.
