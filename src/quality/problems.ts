import type { z } from "zod";

/**
 * Problems in a result file, told without its content. `klyro check report`
 * runs outside a worker's sandbox and prints these to the worker, so a parse
 * error never quotes what the file holds: `JSON.parse`'s own message can
 * quote a stretch of the text, and zod's names unrecognized keys, which only
 * the file chose: they are counted, never named.
 */

/** `not valid JSON`, with the position the parser stopped at when its message gives one. */
export function jsonProblem(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const position = /\bat position (\d+)/.exec(message)?.[1];
  return position === undefined ? "not valid JSON" : `not valid JSON at position ${position}`;
}

/**
 * A key in an issue's path. The schemas read here are objects and arrays with
 * no records or catch-alls, so a string in a path is a key the schema names;
 * one that is not short and plain is still left out, in case a schema grows one.
 */
const PLAIN_KEY = /^[A-Za-z_$][A-Za-z0-9_$-]{0,39}$/;

function pathText(path: readonly PropertyKey[]): string {
  let text = "";
  for (const key of path) {
    if (typeof key === "number") text += `[${key}]`;
    else if (typeof key === "string" && PLAIN_KEY.test(key)) text += text === "" ? key : `.${key}`;
    else text += "[?]";
  }
  return text;
}

function messageOf(issue: z.core.$ZodIssue): string {
  if (issue.code === "unrecognized_keys") {
    const count = issue.keys.length;
    return `${count} extra key${count === 1 ? "" : "s"} the schema does not allow`;
  }
  return issue.message;
}

/**
 * A schema's problems as zod's `prettifyError` lays them out, one `✖` line per
 * issue with `→ at <path>` under it, from the field path and the rule only:
 * the issue's own message names what was expected and the received type,
 * never the received value, and unrecognized keys are only counted.
 */
export function schemaProblems(error: z.ZodError): string {
  const issues = [...error.issues].sort((a, b) => a.path.length - b.path.length);
  return issues
    .map((issue) => {
      const at = pathText(issue.path);
      return at === "" ? `✖ ${messageOf(issue)}` : `✖ ${messageOf(issue)}\n  → at ${at}`;
    })
    .join("\n");
}
