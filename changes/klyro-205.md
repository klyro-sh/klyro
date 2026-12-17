---
type: feature
---
CI now compares screenshots of the Now page, light and dark at 360, 768 and 1280px, with baselines made on Linux in CI. A visual change fails the Web checks job, which uploads the new image, the old one and a diff, until `./zuke webshots` copies the new baselines into the branch.
