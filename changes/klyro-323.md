---
type: feature
---
Klyro can now store API keys, encrypted: `klyro secret set <name>` asks for the value without showing it, `klyro secret list` prints the names, and `klyro secret rm <name>` removes one. No worker can use a stored secret yet; later updates bring that. It needs SOPS 3.10.0 or newer and age (`brew install sops age`), and keeps its key in your macOS login keychain or your Linux Secret Service.
