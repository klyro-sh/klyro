---
type: change
---
Sessions can no longer use the macOS keychain folder (`~/Library/Keychains`), the keychain tools (`security`, `secret-tool`) or git's credential commands. The guard applies this right after the update, and the deny rules from a session's next start. A session started before the update must be started again rather than restored.
