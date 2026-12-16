---
type: change
---
Changing the providers settings (`providers.tracker`, `providers.codeHost` and `providers.repoCodeHosts`) on the Settings page now needs your passkey, and is refused until one is registered; `klyro config set` in a terminal still works. They are marked high risk, since they will decide where Klyro opens and merges changes.
