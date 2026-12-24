---
type: feature
---
`klyro doctor` now tries Codex's sandbox when you bind the worker role to a Codex runtime. It runs a small program on throwaway files in Klyro's state folder and says whether Codex kept it to what a worker may do. Workers still cannot run on Codex; this is one of the checks that has to be in place first. If the check fails, doctor says what to do next.
