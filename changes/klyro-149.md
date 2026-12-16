---
type: feature
---
The clerk now always asks you before it merges a pull request that changes a workflow, the build, a launcher, a lockfile or manifest, or Klyro's own guard and update code, even with auto_merge on. The question names the files. A file whose name differs only in case, such as claude.md, counts too. Add your own paths with the sensitivePaths setting.
