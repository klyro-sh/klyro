---
type: fix
---
The secret store now looks for `sops`, `age-keygen` and `secret-tool` in the usual system and Homebrew folders first, and only then on your `PATH`, so a session that starts a Klyro command cannot choose which of them runs by the order of its `PATH`.
An old `sops` no longer hides a newer one in another folder.
You do not have to change anything.
