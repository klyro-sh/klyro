import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "rolldown/utils";
import "./ts-loader.mjs";

/** With ts-loader.mjs, lets Node run every file of src/: some use syntax that Node's own type stripping refuses. */
registerHooks({
  load(url, context, next) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return next(url, context);
    const path = fileURLToPath(url);
    const { code, errors } = transformSync(path, readFileSync(path, "utf8"));
    if (errors.length > 0) throw errors[0];
    return { format: "module", source: code, shortCircuit: true };
  },
});
