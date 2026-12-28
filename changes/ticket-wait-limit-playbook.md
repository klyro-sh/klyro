---
type: fix
---
A manager now knows that a worker waiting for another ticket is reported as idle after 4 hours while its wait still stands. It leaves such a worker asleep when the other ticket still moves, where before its message ended the wait.
