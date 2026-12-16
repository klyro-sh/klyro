---
type: fix
---
`klyro prove` no longer counts a PR's changelog entry in `changes/` as code to revert. A PR that changes only tests and adds its entry is now skipped as test-only instead of failing as not proved. Results written by an older `klyro prove` are refused; run it again.
