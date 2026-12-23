import { expect, it } from "vitest";
import { z } from "zod";
import { ASSOCIATED_PULL_QUERY, associatedPullSchema, PULL_DETAILS_QUERY, pullDetailsSchema } from "../src/github/pull-details.js";
import { operations } from "../src/linear/operations.js";

/** Each field a query selects, as a dotted path, below its pull request when it reads one; a fragment's fields count for the object it is on. */
function selected(query: string): string[] {
  const text = query.replace(/\([^()]*\)|@\w+/g, "").replace(/\.\.\. on \w+/g, "...");
  const paths = new Set<string>();
  const open: string[] = [];
  let next = "";
  for (const [token] of text.slice(text.indexOf("{", text.indexOf("pullRequest"))).matchAll(/\.\.\.|\w+|[{}]/g)) {
    if (token === "...") next = open.at(-1) ?? "";
    else if (token === "{") open.push(next);
    else if (token === "}") {
      open.pop();
      if (open.length === 0) break;
    } else {
      paths.add(`${open.at(-1)}${token}`);
      next = `${open.at(-1)}${token}.`;
    }
  }
  return [...paths].sort();
}

/** Each key of a schema, nested ones included, as a dotted path. */
function keys(schema: z.core.JSONSchema.BaseSchema, at = ""): string[] {
  const nested = [schema.items, ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].flatMap((s) => (typeof s === "object" && !Array.isArray(s) ? keys(s, at) : []));
  const own = Object.entries(schema.properties ?? {}).flatMap(([key, value]) => [at + key, ...(typeof value === "object" ? keys(value, `${at}${key}.`) : [])]);
  return [...new Set([...own, ...nested])].sort();
}

it("finds nested fields and those of a fragment", () => {
  expect(selected(PULL_DETAILS_QUERY)).toEqual(expect.arrayContaining(["commits.nodes.commit.checkSuites.nodes.checkRuns.nodes.conclusion", "timelineItems.nodes.createdAt"]));
});

// zod drops a field the schema does not name, and refuses an answer without one the query does not ask for.
it.each<[string, string, z.ZodType]>([
  ["PULL_DETAILS_QUERY", PULL_DETAILS_QUERY, pullDetailsSchema],
  ["ASSOCIATED_PULL_QUERY", ASSOCIATED_PULL_QUERY, associatedPullSchema],
  ...Object.entries(operations).map(([name, { query, schema }]) => [`Linear's ${name}`, query, schema] satisfies [string, string, z.ZodType]),
])("%s asks for the fields its schema names, and no other", (_, query, schema) => {
  expect(keys(z.toJSONSchema(schema))).toEqual(selected(query));
});
