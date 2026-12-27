---
type: fix
---
CI on `main` should stop failing at random: the last known unsteady test is fixed. Settings changes sent at the same moment now take turns instead of competing for the config file's lock. The next failed CI run on `main` is filed on klyro-sh/klyro#689, a track that is open, since klyro-sh/klyro#576 is finished.
