---
type: feature
---
The quality gate can now also check JavaScript and Python dependencies with OWASP's CVE Lite CLI, which knows npm's own advisories and CVEs that OSV does not list yet, and for many findings in npm packages you depend on directly shows the command that fixes them. It is optional: install it with `brew install cve-lite-cli` or `npm install -g cve-lite-cli`, and add `cve-lite` to the required scanners in Settings > Safety if a missing one should block a merge. It sends the names and versions of all packages in a changed lockfile, private ones included, to OSV and npm.
