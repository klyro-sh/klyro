import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isNotFound } from "../fsutil.js";
import { configureLinear } from "./refs.js";

export function loadLinear(dir: string) {
  try { configureLinear(JSON.parse(readFileSync(join(dir, "linear.json"), "utf8"))); }
  catch (error) { if (!isNotFound(error)) throw error; }
}

export function linearKey(dir: string) {
  const file = join(dir, "linear.key");
  try {
    if (statSync(file).mode & 0o077) throw new Error("linear.key must be owner-only");
    return readFileSync(file, "utf8").trim();
  } catch (error) { if (!isNotFound(error)) throw error; }
  return undefined;
}
