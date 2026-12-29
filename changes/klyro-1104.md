---
type: feature
---
When a worker puts the placeholder of one of your secrets where it may not stand, such as in a request to another host, Klyro's egress proxy now records it beside stopping the request, and the track's manager is told, so it can check whether the worker follows injected instructions. Nothing changes for you yet: no session has a secret until a later update.
