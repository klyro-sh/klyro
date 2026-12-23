---
type: fix
---
A pull request with many new screenshots or other large files can be scanned now. Before, `klyro check scan` failed once the diff passed 16 MB, so the pull request could not merge. The limit is now 128 MB, about 70 MB of images; above it the scan says to split the pull request.
