---
type: feature
---
A standing folder-trust approval (`klyro repo-trust ask`) and the list in `gates.folderTrust` now also cover a repository's workers on Codex CLI, once workers can run there. An approval you signed before this update keeps covering Claude Code only: to cover both, run `klyro repo-trust revoke <repo>` and then `klyro repo-trust ask <repo>`. A repository already on the list is covered on both without a new question. `klyro repo-trust list` shows what each approval covers.
