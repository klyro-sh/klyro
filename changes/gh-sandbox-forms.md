---
type: fix
---
Workers can now open the follow-up issue their playbook asks for and read a PR's reviews with `--paginate`, both of which failed inside the sandbox before. The worker playbook now shows `gh api` calls that run outside the sandbox: the path first, and text with backticks sent from a file. A worker that tries `gh event listen` is told to wait with `klyro worker wait-review` instead.
