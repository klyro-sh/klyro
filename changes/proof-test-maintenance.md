---
type: fix
---
Klyro's own test suite no longer fails now and then while cleaning up after test/proof.test.ts with "ENOTEMPTY", which made `klyro prove` on Klyro's PRs report a failure when every test had passed.
