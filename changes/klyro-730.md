---
type: feature
---
`klyro worker issue` prints a ticket's title, text and all its comments, on GitHub and on Linear. A worker can use it to read its own ticket or another one with your sign-in, outside its sandbox, and it changes nothing. Lines other people wrote are marked and escaped, a commenter from outside your Linear workspace is marked as external, and the brief is left out, as only `klyro brief show` checks its review. Nothing is printed when a part cannot be read. Workers are not told to use it yet.
