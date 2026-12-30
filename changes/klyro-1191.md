---
type: feature
---
A ticket's brief can now name the secrets its worker needs, with a line such as `secrets: openai, stripe`: names only, never a value. Klyro does not let such a ticket become ready while its worker would not get one of them, and tells the manager which one is missing, does not count or has no value stored, so you are asked before the work starts instead of halfway through. Briefs without the line work as before.
