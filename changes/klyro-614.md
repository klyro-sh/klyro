---
type: feature
---
`klyro change comments <change>` prints the comments of a pull request and the texts of its reviews, where the AI reviewer's summary is. It uses your sign-in outside the worker's sandbox and changes nothing. Each line other people wrote is marked and escaped, a hidden comment is shown as hidden, and nothing is printed when a part cannot be read. `klyro worker wait-review` now sends a worker to this command and `klyro change threads` when a review lands.
