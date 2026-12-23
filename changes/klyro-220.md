---
type: feature
---
New settings `gates.messagePeople` and `gates.breakingChanges`: with `decide`, a track's manager messages other people, or changes a public contract in a way that breaks users, without asking you. Klyro records each such decision and `klyro doctor` counts them, but does not check what the manager then does. Workers and the triage still ask, and the default, `ask`, keeps asking you. Stop and start running managers for it to apply. Before going back to an older Klyro, remove both from `config.json`; after it, restart your managers.
