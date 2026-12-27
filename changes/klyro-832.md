---
type: feature
---
`klyro secret rotate-key` replaces the key that opens your stored secrets. The secrets stay the same, and none is lost if the command fails or is stopped; only a power loss at the wrong moment can still cost them, mostly on Linux. Copies of the store file made before it need the old key, which is removed from your keychain. If the old key may have leaked, also replace each secret with `klyro secret set`.
