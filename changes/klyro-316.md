---
type: fix
---
When `klyro worker push` or `fetch` refuses an origin that is not on github.com, it no longer prints a password or token held in the origin's URL; it shows `***` instead.
