---
type: feature
---
A session whose turn ends on an API error, such as an overload or a rate limit, now carries on by itself after 1, 3 and then 10 minutes instead of sitting idle. When three retries do not help, its manager is told, and you are if it stalls again. A lost login or a billing problem goes to "Needs you" on the Now page. The Now and Sessions pages show such sessions as "retrying" or "stalled". Sessions already running when you update get this once they are restarted.
