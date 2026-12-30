---
type: feature
---
With CVE Lite CLI installed, `klyro check scan` now also keeps an SBOM, the list of a repo's packages with versions and known licences, whenever a pull request changes a JavaScript or Python lockfile: one of the code it starts from and one of its head. They are kept in Klyro's state folder, in CycloneDX and SPDX, and never change the scan's result. JavaScript lockfiles are read offline. A changed Python lockfile sends its package names and versions out, as its scan already does, now also those from before the change.
