---
type: feature
---
`klyro verify` now also compares your build with the one the release published. It downloads the release's list of file hashes from GitHub with `gh`, checks that Klyro's release workflow made it, and compares every file in `dist/`. Your install builds `dist/` itself, so a difference prints `warn build:` and is a reason to look, not proof of a change. The check fails only when it cannot be made. `klyro doctor` and System > Health say when the build differs.
