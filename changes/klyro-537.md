---
type: fix
---
Sessions can write about your commands again. `klyro recall`, `klyro friction add`, `klyro remember`, `klyro finding add`, `klyro worker ask` and `klyro session send` no longer refuse a text in single quotes because it names a command that is yours, such as `klyro track set`. The commands themselves stay yours, and every other command that names one is still refused, now with a sentence that says the text caused it.
