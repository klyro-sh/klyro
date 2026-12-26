---
type: change
---
More of signed releases is prepared. Klyro's build can now check a pushed release tag (its signature, its place on `main` and its version) and write the files a release will carry: the checksums of the built files, a list of the packages it uses (SBOM) and a list of its cryptography (CBOM). Nothing is published yet, and `klyro update` works as before.
