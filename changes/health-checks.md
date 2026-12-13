---
type: fix
---
Health no longer says you are signed out of GitHub when `gh` was only slow to answer: it now waits up to 30 seconds, and otherwise says it could not check. The branch protection warning has a Keep the bypass button: sign with your passkey and the warning goes away, while a missing rule still warns. It also says who can bypass the rules, such as repository admins, in plain words.
