---
type: fix
---
A ticket held for your merge approval no longer gets stuck when its PR goes stale. After a conflict, a new push or requested changes, the clerk moves it back to review, so its worker is woken when a review asks for changes, and it asks you again when the PR is ready and still needs your answer. The Now page shows "waits for your merge approval" only while a question really waits for you. While a ticket is held after your "Hold it", no newer version of its PR merges without your answer about it, also with autoMerge on.
