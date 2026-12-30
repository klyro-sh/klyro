---
type: feature
---
With the release reminder on, its Inbox item now names the commit to tag once `main` has the version to release: the newest one whose CI is green, macOS included. It shows the commands to sign, check and push the tag with the version and the commit filled in, each with a Copy button. Klyro runs none of them. When no commit can be tagged yet, the item says which full check is missing or red. For this the hourly job reads CI on `main` from GitHub with your sign-in.
