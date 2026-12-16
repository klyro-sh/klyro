---
type: feature
---
Settings now name Klyro's providers: `providers.tracker`, `providers.codeHost` and `providers.repoCodeHosts` (a repo's own code host). All default to GitHub, so nothing changes for you. An unknown provider is refused when the config loads, and `klyro doctor` and the Health page list the providers in use.
