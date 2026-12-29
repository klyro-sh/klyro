---
type: feature
---
When a worker uses the placeholder of one of your secrets where it may not stand, the Inbox now shows it as "Did the worker on … misuse a secret?", with the secret, the place and the first host. "Settle" makes the item go away and never removes a misuse the item did not show. `klyro secret misuse` lists them all, and `klyro secret misuse settle <session>` settles one session's in a terminal. No session has a secret yet, so no item appears until a later update.
