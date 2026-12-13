---
type: fix
---
`klyro check report` no longer lets a file path, a scanner's output or a proof test path forge one of Klyro's markers in the PR body. It now refuses a PR body whose Klyro markers are duplicated, unpaired, out of order, overlapping or outside the `## Security and review` section, names the marker, and writes nothing until the body is edited by hand.
