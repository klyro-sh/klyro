---
type: fix
---
On a Mac, workers now know that tests which start a local server cannot run in their sandbox: they run the rest, name those tests in the pull request, and read their result in CI, instead of treating it as a failure to chase. Local ports stay closed to workers on purpose, since opening them would also let a worker reach Klyro's own page.
