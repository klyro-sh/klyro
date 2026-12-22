---
type: feature
---
A new `gates` section in the config sets auto merge, the passkey for ask-first answers and the dependency lines for every track at once; a track's own switch still wins. The defaults are as before. Only you change a gate, in a terminal or signed with your passkey on the Settings page, and each merge or answer a loosened gate lets through names it. `klyro track set <track> <switch> default` drops a track's own value. A track that keeps its own tighter gate is now removed only in a terminal. Remove `gates` before going back to an older build.
