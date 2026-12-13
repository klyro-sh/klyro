---
type: feature
---
New setting `selfImprovement.track`. Set it to a track, and the triage stops opening its own PRs: it files each fix to Klyro as a new ticket on that track, and tells the track's manager. The ticket then gets a brief, a worker and a PR like any other, and merges under that track's switches, Merge without asking included. `klyro ticket add` opens such a ticket. Off by default; changing it needs your passkey.
