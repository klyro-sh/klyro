---
type: fix
---
A worker that must wait for another ticket is no longer told that the ticket is "not a ticket of any track" or "is new" when the runner started it a few minutes ago. `klyro worker waiting ticket` now reads such a ticket from the tracker before it refuses. While Klyro cannot read the tracks from GitHub, the clerk also no longer reports a worker asleep on a ticket because of an out-of-date status.
