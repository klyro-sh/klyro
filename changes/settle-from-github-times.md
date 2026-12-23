---
type: change
---
Ready pull requests merge sooner, often one clerk run (about 10 minutes) earlier. The two-minute wait before a merge used to start when the clerk first saw the pull request ready, so the merge always took a second run. The clerk now counts from GitHub's own times for the last check, review or push, and merges on its first run when those two minutes have already passed. A pull request that changed less than two minutes ago still waits.
