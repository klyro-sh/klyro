---
type: fix
---
Workers can read their track's switches again. The sandbox blocked `klyro track list`, so a worker could not see whether the scenario check or the quality gate was on and had to guess. Workers already running keep the old sandbox until they are started again.
