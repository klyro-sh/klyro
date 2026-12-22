---
type: feature
---
The result of a `ships: none` ticket now ends with a fixed acceptance list: one `PASS` or `FAIL` line per acceptance item of the brief. `klyro brief show <ticket> --acceptance` prints the items to copy, and `klyro worker report` tells the worker when an item is missing, miscopied or marked `FAIL`. Klyro checks the list's form, not whether a claim is true: you still accept each result in the inbox.
