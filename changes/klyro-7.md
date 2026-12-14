---
type: feature
---
Sessions can now share what they learn about a repo. `klyro remember owner/repo '<fact>'` stores a short fact, such as which command runs the tests, and `klyro recall owner/repo [words]` lists the repo's facts, newest first. Facts are kept per repo, at most 200, and a repeat is counted instead of stored twice.
