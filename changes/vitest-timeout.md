---
type: fix
---
Klyro's own tests that start real git processes no longer fail at the 5-second limit on a busy machine. `klyro prove` and CI on Klyro's repo give each test 20 seconds, which fails only a test that hangs.
