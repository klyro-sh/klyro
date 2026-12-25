---
type: feature
---
Klyro can now read a pull request's text and a CI job's log itself: `klyro change view <change> --body` prints the body, and `klyro change checks <change> --log <job>` prints the end of the log of a finished GitHub Actions job, only the failed step's lines when there is one. Add `--skip <n>` to read further back. Workers can use both with your sign-in, as they already could `klyro change view` and `klyro change checks`. The text is marked as other people's, since anyone who can open a pull request can write it.
