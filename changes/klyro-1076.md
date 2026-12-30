---
type: feature
---
Klyro can open the pull request that sets the version of a release that is due. Turn on `releaseReminder.versionPullRequest` in Settings > Housekeeping; it is off by default, and the page asks for your passkey. The hourly job then opens it from a new branch with your sign-in, and the Inbox item links to it. It changes only the version in `package.json` and `package-lock.json` and adds a changelog entry. You still merge it, and sign and push the tag.
