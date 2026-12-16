---
type: change
---
Workers make fewer GitHub calls: `klyro check report` and `klyro worker wait-review` reuse the clerk's read of a ticket's pull requests from the last 2 minutes instead of reading the same list again, and read GitHub as before when that read is older or does not match.
