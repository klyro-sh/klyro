---
type: change
---
When CI fails on `main` again with a new cause while the triage works on the first one, Klyro now tells the triage. Before, nobody heard of it until the next failure. A cause is new when CI's report names a test file, or a job without one, that the issue did not name before. The limits stay: 3 notices for one failure and 3 started sessions a day. When the 3 notices are used up, your Inbox shows the new cause. The title of these Inbox items is now "A failure on main needs you".
