---
type: feature
---
`klyro doctor` and System > Health now show the last `klyro verify` result as "Installed packages": whether it passed, when it ran, and whether your dependencies changed since. A failed check that still fits what is installed shows as a failure, and also in your Inbox, with the command to run again. Neither ever starts a check itself: run `klyro verify` when you want a new result.
