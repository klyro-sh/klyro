---
type: fix
---
A proof that runs out of time because the machine is busy no longer counts against the change, or for it. `klyro prove` runs the tests of the pull request once more when the load has fallen. When they time out under load again, or the run without the change does, it says `Could not prove now` and exits with 75, with no result to report. Before, it said `Head failed`, and workers looked for a fault that was not there; a timeout without the change even passed as proof. On a calm machine a timeout counts as before.
