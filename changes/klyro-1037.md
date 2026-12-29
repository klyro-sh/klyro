---
type: change
---
A repo can now say that its proof, that a pull request's tests fail without its change, is made in CI: `ci` in `.klyro/proof.json`. Workers of such a repo run no proof on your machine. They take the result from the pull request's CI run and report it as before. Klyro's own repo uses this, so its workers no longer wait in line for hours to prove a change on your Mac. `klyro prove --here` still runs a proof on the machine when CI cannot make one. Every other repo is proved as before.
