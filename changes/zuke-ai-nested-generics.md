---
type: fix
---
The AI review of Klyro's own pull requests now sees nested generics such as `Promise<Array<Foo<T>>>` as they are written. It used to be shown `T_` in place of `T`, and reported errors that were not in the code. This comes with `@zuke/ai` 2.19.1; `@zuke/core` moves to 1.94.0.
