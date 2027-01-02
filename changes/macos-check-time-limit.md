---
type: fix
---
The full check on macOS that runs on `main` may now take 30 minutes instead of 20. It often needed almost all of the 20, so slower runs were cancelled and `main` looked broken though no test had failed.
