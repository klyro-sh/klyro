---
type: fix
---
`klyro prove` no longer says "Not proved" for a pull request that changes only tests when one of them is a suite the test command does not run. It skips the proof, as for any pull request that changes only tests.
