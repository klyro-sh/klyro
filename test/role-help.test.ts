import { describe, expect, it } from "vitest";
import { pluginDir } from "../src/plugin/hooks.js";
import { checkAdditions, readAgents, SESSION_ROLES } from "../src/roles.js";
import { BLIND_PICK, type HelperAccess, ROLE_HELP, type RoleHelp } from "../src/web/shared-role-help.js";

const agents = await readAgents(pluginDir());
const entries = Object.entries(ROLE_HELP);
/** Every text of an entry, by field; `access` is a value, not a text. */
const textsOf = (help: RoleHelp) => Object.entries(help).filter(([field]) => field !== "access") as [string, string][];

function accessOf(tools: string | undefined): HelperAccess {
  // A file with no `tools:` line gives the helper every tool.
  const names = tools?.split(",").map((t) => t.trim()) ?? ["Edit"];
  if (names.includes("Edit") || names.includes("Write")) return "edits-files";
  return names.includes("Bash") ? "runs-commands" : "reads";
}

describe("the help of the roles", () => {
  it("has an entry for every session role, the blind pick and every agent file, and for nothing else", () => {
    expect(agents.length).toBeGreaterThan(0);
    expect(Object.keys(ROLE_HELP).sort()).toEqual([...SESSION_ROLES, BLIND_PICK, ...agents.map((a) => a.name)].sort());
  });

  it("gives each helper the access its tools have, and every other role its own words", () => {
    const access = Object.fromEntries(entries.map(([name, help]) => [name, "access" in help ? help.access : undefined]));
    expect(access).toEqual({
      ...Object.fromEntries([...SESSION_ROLES, BLIND_PICK].map((name) => [name, undefined])),
      ...Object.fromEntries(agents.map((a) => [a.name, accessOf(a.tools)])),
    });
  });

  it.each(agents.map((a) => [a.name, a.model]))("names the model %s ships with, %s", (name, model) => {
    expect(model).toBeDefined();
    expect(ROLE_HELP[name]?.model.toLowerCase()).toContain(`ships with ${model}`);
  });

  it.each(entries)("keeps every text of %s within its length, and says to leave the model as the usual advice", (_, help) => {
    for (const [field, text] of textsOf(help)) {
      expect(text.trim(), field).not.toBe("");
      expect(text.length, field).toBeLessThanOrEqual(field === "does" ? 140 : 400);
    }
    expect(help.model).toContain("Leaving it so is the usual advice.");
  });

  it("names no helper that does not exist", () => {
    const named = entries.flatMap(([name, help]) => textsOf(help).flatMap(([field, text]) => [...text.matchAll(/klyro-[a-z-]*[a-z]/g)].map(([helper]) => ({ in: `${name}.${field}`, helper }))));
    expect(named.filter(({ helper }) => !Object.hasOwn(ROLE_HELP, helper))).toEqual([]);
  });

  it("gives only examples that can be saved as additions, none for the blind pick, and says so where there is none", () => {
    for (const [name, { example, prompt }] of entries) {
      if (example === undefined) expect(prompt, name).toMatch(/^It (rarely needs one|takes no additions)/);
      else expect(checkAdditions(example), name).toBe(example);
    }
    expect(ROLE_HELP[BLIND_PICK]?.example).toBeUndefined();
  });

  it.each(["klyro-security-reviewer", "klyro-code-reviewer", "klyro-brief-reviewer", "klyro-premise-checker"])("warns that a cheaper model for %s may miss real problems", (name) => {
    expect(ROLE_HELP[name]?.model).toContain("A cheaper one may miss real problems");
  });

  it("describes small tickets for the worker only", () => {
    expect(entries.filter(([, help]) => help.small !== undefined).map(([name]) => name)).toEqual(["worker"]);
  });
});
