import { globSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { transformWithOxc } from "vite";
import "./ts-loader.mjs";

/**
 * With ts-loader.mjs, lets Node run every file of src/: some use syntax that Node's own type stripping refuses.
 * Vite's transform is async and a load hook is not, so every file is transformed before the first one loads.
 */
const src = join(import.meta.dirname, "..", "src");
const sources = new Map(
  await Promise.all(
    globSync("**/*.ts", { cwd: src }).map(async (file) => {
      const path = join(src, file);
      const { code } = await transformWithOxc(readFileSync(path, "utf8"), path, { sourcemap: false });
      return [pathToFileURL(path).href, code];
    }),
  ),
);

registerHooks({
  load(url, context, next) {
    const source = sources.get(url);
    return source === undefined ? next(url, context) : { format: "module", source, shortCircuit: true };
  },
});
