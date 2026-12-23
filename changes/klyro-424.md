---
type: feature
---
A worker can now fetch a CI artifact of its own pull request, such as the screenshots CI made: `klyro worker artifact <run> <name>` saves it as a zip file in the worker's folder. It takes only runs of the pull request's current commit, sends your GitHub sign-in only to GitHub's API, and never unpacks the file; the worker does that inside its sandbox. `klyro worker push` refuses a commit that adds the downloaded files.
