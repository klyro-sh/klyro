---
type: feature
---
Klyro can remind you to cut a release. Set `releaseReminder.repo` to the repository you sign releases for, and the Inbox shows one item when 14 days have passed since the last signed release and something has merged, or as soon as a security fix has merged. `releaseReminder.afterDays` changes the 14 days, and "Not now" hides the item for a week. It is off by default. A changelog entry can now say `security: true`, for a fix that users should get without waiting.
