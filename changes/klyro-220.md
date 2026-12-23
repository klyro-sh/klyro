---
type: feature
---
New settings `gates.messagePeople` and `gates.breakingChanges`: with `decide`, a track's manager messages other people, or makes a change that breaks users, without asking you. Klyro records each such decision and `klyro doctor` counts them, but does not check what the manager then does. The default, `ask`, keeps asking you; workers and the triage always ask. Sessions now run `klyro decision post` only as a whole command. Stop and start running managers for it to apply. Before going back to an older Klyro, remove both from `config.json`; after it, restart your managers.
