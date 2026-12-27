---
type: feature
---
A background job that keeps failing now gets fixed without you having to notice. When a step of the daily job, the runner, the clerk or auto update fails 3 times in a row over at least 2 hours (6 for a network error or a rate limit), Klyro files it in the friction log for the triage. System > Health and `klyro doctor` name each such step in the new Job steps check. When no triage will settle it, for example because the triage itself fails or is off, or 3 days did not help, it shows in your Inbox.
