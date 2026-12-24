/**
 * `klyro ticket signatures` (klyro-sh/klyro#701): whether the branch a
 * ticket's pull requests go to requires signed commits. An answer that could
 * not be read must say so, and never read as a no.
 */
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { FakeGitHub, type FakeProtection } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const TOKEN = "fake-test-token";
const UNSAID = "the host did not say whether signed commits are required, or the branch has more rules than Klyro reads";
const FORBIDDEN = "classic protection needs admin access to read";

const FULL_PAGE: FakeProtection["rulesets"] = [{ id: 8, name: "many", rules: Array.from({ length: 100 }, () => ({ type: "deletion" })), bypass_actors: [] }];
const SIGNED: FakeProtection["rulesets"] = [{ id: 7, name: "main", rules: [{ type: "required_signatures" }], bypass_actors: [] }];

function world(protection: Partial<FakeProtection> = {}, options: { branch?: string; repoMissing?: boolean } = {}) {
  const gh = new FakeGitHub();
  const branch = options.branch ?? "trunk";
  gh.defaultBranches.set("o/r", branch);
  gh.protections.set("o/r", { branch: encodeURIComponent(branch), rulesets: [], ...protection });
  const paths: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    paths.push(new URL(String(input)).pathname);
    if (options.repoMissing === true) return new Response(JSON.stringify({ message: "zz-not-found" }), { status: 404, headers: { "content-type": "application/json" } });
    return gh.fetch(input, init);
  }) as typeof globalThis.fetch;
  const { run, calls } = fakeRunner(() => undefined);
  const printed = { out: "", failed: false };
  const klyro = async (...args: string[]): Promise<string> => {
    printed.out = "";
    const program = buildProgram({
      env: { GITHUB_TOKEN: TOKEN },
      paths: await tempPaths(),
      run,
      out: (text) => {
        printed.out += text;
      },
      fail: () => {
        printed.failed = true;
      },
      interactive: async () => 0,
      github: { fetch, throttle: false },
      clock: new FakeClock(),
    });
    // Neither setting reaches the subcommands registered already.
    for (const command of [program, ...program.commands.flatMap((c) => [c, ...c.commands])]) command.exitOverride().configureOutput({ writeErr: () => {} });
    await program.parseAsync(["node", "klyro", "ticket", "signatures", ...args]);
    expect(printed.out).not.toContain(TOKEN);
    return printed.out;
  };
  return { klyro, printed, paths, calls };
}

describe("klyro ticket signatures", () => {
  it.each<[string, Partial<FakeProtection>, string, { signatures: string; reason: string | null }]>([
    ["required", { rulesets: SIGNED }, "signed commits are required", { signatures: "required", reason: null }],
    ["required, though a part cannot be read", { rulesets: SIGNED, classic: "forbidden" }, "signed commits are required", { signatures: "required", reason: null }],
    ["not required", {}, "signed commits are not required", { signatures: "not-required", reason: null }],
    ["not known after a 403", { classic: "forbidden" }, `not known whether signed commits are required, which is not a no: ${FORBIDDEN}`, { signatures: "not-known", reason: FORBIDDEN }],
    ["not known after a 404 that hides why", { classic: "hidden" }, `not known whether signed commits are required, which is not a no: ${UNSAID}`, { signatures: "not-known", reason: UNSAID }],
    ["not known with more rules than are read", { rulesets: FULL_PAGE }, `not known whether signed commits are required, which is not a no: ${UNSAID}`, { signatures: "not-known", reason: UNSAID }],
  ])("%s", async (_case, protection, answer, json) => {
    const w = world(protection);
    expect(await w.klyro("o/r#1")).toBe(`o/r trunk: ${answer}\n`);
    expect(JSON.parse(await w.klyro("o/r#1", "--json"))).toEqual({ repo: "o/r", branch: "trunk", ...json });
    expect(w.printed.failed).toBe(false);
  });

  it("reads the repo a Linear ticket's pull requests go to, and not the ticket", async () => {
    const w = world({ rulesets: SIGNED });
    expect(await w.klyro("linear:example:o/r:APP-42")).toBe("o/r trunk: signed commits are required\n");
    expect(w.paths).toEqual(["/repos/o/r", "/repos/o/r/rules/branches/trunk", "/repos/o/r/branches/trunk/protection", "/repos/o/r/rulesets/7"]);
  });

  it("writes out a terminal escape in the branch's name, in text and in JSON", async () => {
    const w = world({}, { branch: "evil\u001b[2J" });
    const shown = String.raw`evil\u001b[2J`;
    const [text, json] = [await w.klyro("o/r#1"), await w.klyro("o/r#1", "--json")];
    expect(text).toBe(`o/r ${shown}: signed commits are not required\n`);
    expect(JSON.parse(json)).toEqual({ repo: "o/r", branch: shown, signatures: "not-required", reason: null });
    for (const out of [text, json]) expect(out).not.toContain("\u001b");
  });

  it.each([
    ["a ref it cannot parse", ["o/r"], "o/r"],
    ["a second argument", ["o/r#1", "o/r#2"], "too many arguments"],
  ])("refuses %s before any request", async (_case, args, message) => {
    const w = world();
    await expect(w.klyro(...args)).rejects.toThrow(message);
    expect(w.printed.out).toBe("");
    expect(w.paths).toEqual([]);
    expect(w.calls).toEqual([]);
  });

  it.each([[[]], [["--json"]]])("fails with the host's reason, and prints no answer, when the repo cannot be read: %j", async (options) => {
    const w = world({}, { repoMissing: true });
    await expect(w.klyro("o/r#1", ...options)).rejects.toThrow("zz-not-found");
    expect(w.printed.out).toBe("");
  });
});
