---
type: feature
---
On a pull request that changes a JavaScript or Python lockfile, Klyro's security section now lists the packages it adds, removes and changes, with their versions and, where the lockfile records them, licences. An upgrade that also changes the licence shows both licences. The list comes from the two SBOMs that `klyro check scan` keeps, so it needs CVE Lite CLI; without them one line says why there is no list. Long lists are cut with a count, and the list never changes whether a pull request passes.
