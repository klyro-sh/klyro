---
type: feature
---
System > Health now says when this computer itself slows work down: when it has been short of memory or has had less than 10 GB of free disk space for an hour, or overloaded for three hours. For memory and load it names the program that uses the most, by its name only. The entry is marked "Got worse" when it goes on, and goes away by itself once a check finds the cause gone. Klyro only shows it: it stops nothing and sends no message. For API clients: such a signal in `GET /health` has no `ticket`.
