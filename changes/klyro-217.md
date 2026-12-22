---
type: feature
---
A new `gates` config section sets auto merge, the passkey for ask-first answers and the dependency lines for every track; a track's own switch still wins and the defaults stay. Only you change a gate, in a terminal or signed on the Settings page, and each merge or answer it lets through names it. `klyro track set <track> <switch> default` drops a track's own value. A track with its own tighter gate is removed only in a terminal. The guard now keeps sessions from every page route that changes something. Remove `gates` before going back to an older build.
