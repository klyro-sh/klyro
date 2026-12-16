---
type: change
---
CI now runs the macOS full check only after the Ubuntu one passes, so a failing PR no longer waits on a scarce macOS runner, and merges to main no longer cancel each other's checks.
