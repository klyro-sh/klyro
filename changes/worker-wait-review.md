---
type: feature
---
Workers now pick up their PR's AI review within about 30 seconds of it landing. After each push or review request, a worker runs `klyro worker wait-review` as a background shell. The shell waits in code, spending no tokens, and wakes the worker when the review and the head's checks are done, instead of leaving it idle until the clerk's next run.
