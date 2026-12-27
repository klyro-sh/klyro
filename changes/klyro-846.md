---
type: change
---
The setting `selfImprovement.track` is gone: the daily triage no longer files its fixes as tickets on a track. It opens issues, or with `selfImprovement.fixes: prs` pull requests, which Klyro merges once you said yes in the Inbox. A config file that still holds the key loads as before; the key does nothing, and you can take it out. `klyro ticket add` now takes only the track's own repo. Tickets the triage already filed on a track go on as usual.
