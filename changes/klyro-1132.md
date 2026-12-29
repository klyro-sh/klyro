---
type: feature
---
`klyro stats --cost` and the weekly scorecard now show what the decision inbox's blind picks spent, in a new table "One-shot calls": the calls, how many failed and their tokens, by runtime and model, against the period before. Klyro keeps one line per call in `ask-runs.jsonl` on your machine, with times, names and numbers only, never the question or the answer. Picks made before this update are not in it.
