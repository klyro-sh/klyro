---
type: change
---
A signed release now publishes itself. When you push a signed `vX.Y.Z` tag, a workflow checks it, builds it and creates a GitHub release with the checksums of the built files, the list of packages (SBOM), the list of cryptography (CBOM) and signed proof of where they were built (provenance). A tag that fails the check publishes nothing. Before the first tag, set the tag rule that `docs/releasing.md` describes. `klyro update` works as before.
