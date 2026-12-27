---
type: feature
---
`klyro check scan` now also looks for the values of your secret store in every commit of a pull request, in file names and commit messages too, as they are or encoded. A hit, or a store that cannot be read, fails `klyro/security`. To clear a hit, revoke the secret where it was made and store the new one with `klyro secret set`. The pull request itself says only that it holds a stored secret; `klyro check scan` shows which one and where. With no stored secrets nothing changes.
