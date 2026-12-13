---
type: feature
---
New `klyro overlaps` lists open tickets of one repo whose briefs or pull requests name the same files, so two workers do not change the same code at once. The manager runs it before it readies a ticket, and `klyro overlaps accept <ticket> <other> --reason "<why>"` records a pair that may run together. Workers cannot run either command.
