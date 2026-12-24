---
type: change
---
Settings no longer has a list that edits every key as raw text. The Linear team mapping (`providers.linear`) has its own row with four fields in General, under Providers. Each runtime's settings are in Safety, which also adds and removes a runtime; to set all runtimes at once, run `klyro config set runtimes '<JSON>'` in a terminal. The section "Config file" takes the list's place: it shows where your config file is and what it holds, and changes nothing. A failed Linear check in Health links to the mapping.
