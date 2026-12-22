---
type: change
---
Nothing changes in how Klyro works today. A shared set of tests now says what every AI runtime must do before Klyro runs sessions on it: keep the deny rules and the sandbox, never read ticket text as a command option, and never leak a secret into an error. Claude Code passes it, and each later runtime has to.
