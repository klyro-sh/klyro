---
type: fix
---
The daily snapshot is written again on an install with much state, where it failed with "tar: timed out after 30000 ms". Snapshots are also smaller: they leave out Klyro's own copies of the scanned repositories and the code checkouts in managers' folders, which Klyro can fetch again. The managers' briefs, records and notes stay in. Writing one may now take up to 10 minutes, and two snapshots at the same time no longer break each other.
