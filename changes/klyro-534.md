---
type: fix
---
Ready pull requests now merge sooner when several are waiting. After each merge GitHub needs a moment to work out again whether the repo's other pull requests can merge, and Klyro took that for "not ready" and started their two-minute wait over. It now keeps the wait and looks again on the next run; it still never merges, or asks you about, a pull request before GitHub has answered. The clerk's log also says why a pull request stopped being ready.
