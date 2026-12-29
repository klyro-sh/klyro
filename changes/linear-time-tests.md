---
type: fix
---
The tests that check that Klyro reads very long text quickly no longer fail because of one slow moment on a busy machine. Each now gets up to three tries and fails only when all of them are slow. Before, `klyro prove` could fail a pull request that had nothing to do with it.
