---
type: fix
---
A worker waiting for its PR's review now wakes when the AI reviewer finishes with only a summary comment, as it does when a finding stays open and there is nothing new to say. Before, `klyro worker wait-review` ran to its 30-minute timeout. Only a comment by a reviewer with write access counts, and it is never taken for an approval.
