---
type: fix
---
A worker waiting for its PR's review is no longer woken by an out-of-date one. An approval that GitHub carried over to a new head ends the wait only once the head's checks are done, or after 10 minutes. After a review request with nothing to push, workers now run `klyro worker wait-review --after-request`, which ignores a change request they already answered.
