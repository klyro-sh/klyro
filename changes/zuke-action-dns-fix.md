---
type: fix
---
The AI review of a pull request no longer fails at its checkout because the runner "could not connect to github.com". The workflows now use version 1.0.13 of the Zuke action, whose network block no longer drops allowed hosts on GitHub runners with a changed DNS setup.
