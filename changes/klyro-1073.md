---
type: change
---
A proof can be much shorter. A repo can name a command in `.klyro/proof.json` (`changedTests`) that runs only the test files a pull request changes. `klyro prove` then starts with those, and runs every test without the change only when they give no answer. Every test still has to pass at the head. Klyro's own repo uses it, and its proof now stops at the first failing test. A repo that sets nothing is proved as before.
