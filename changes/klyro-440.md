---
type: change
---
Proofs no longer fail because several run at once: `klyro prove` now waits for another proof on the machine to end, and before each run it waits up to 10 minutes while the machine is busy. It says what it waits for, and goes on by itself after 60 minutes at most. A proof can take up to 80 minutes longer, so a worker with a background command counts as waiting for up to 4 hours instead of 3.
