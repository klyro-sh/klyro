---
type: feature
---
A worker with nothing left to do until you answer a decision can now say so, with `klyro worker waiting decision <id>`. While the decision is open, Klyro no longer nudges that worker about every 10 minutes or reports it to its manager as idle, which cost a model turn each time. Klyro wakes it when you answer or the decision is withdrawn. If the decision is still open after 12 hours, its manager hears of it.
