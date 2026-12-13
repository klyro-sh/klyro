---
type: change
---
Workers must put the text of `klyro worker ask`, `klyro friction` and `klyro finding add` in single quotes and run each on its own. The guard refuses any shell syntax outside those quotes, since these commands run outside the worker's sandbox.
