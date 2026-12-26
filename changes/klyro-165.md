---
type: change
---
`klyro verify` checks your own install: that every package in `node_modules/` holds the files `package-lock.json` names by hash, with nothing added, and that npm's registry signatures verify. It prints one line per check and exits with 1 on a failure. It may download packages from the npm registry and changes nothing in the clone. Checks that the clone is a signed release and that the build matches it come later.
