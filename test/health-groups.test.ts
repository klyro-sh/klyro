import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { checkPlace } from "../web/src/views/health-groups.js";
import { fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** The names of the checks `klyro doctor` returns, with this config or the default one. */
async function doctorNames(config?: unknown): Promise<string[]> {
  const paths = await tempPaths();
  if (config !== undefined) {
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, JSON.stringify(config));
  }
  const checks = await runDoctor({
    env: { GITHUB_TOKEN: "test-token" },
    paths,
    home: dirname(paths.configDir),
    root: await tempDir(),
    run: fakeRunner(() => undefined).run,
    platform: "darwin",
    nodeVersion: "v26.13.1",
    github: { fetch: fakeGraphQlFetch({ body: { data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } } }).fetch, throttle: false },
    keyExchange: async () => ({ protocol: "TLSv1.3", group: "X25519MLKEM768" }),
    linearFetch: async () => new Response("", { status: 401 }),
  });
  return checks.map((c) => c.name);
}

describe("the Health tab's groups", () => {
  it("has a group other than Other for each check of the default config", async () => {
    const names = await doctorNames();
    // The two checks only a set root adds, and a runtime's.
    expect(names).toEqual(expect.arrayContaining(["klyro", "klyro command", "runtime claude-code", "job steps"]));
    expect(names.filter((name) => checkPlace(name).group === "Other")).toEqual([]);
  });

  it("puts only the Linear check, with its own label, in Other when Linear is the tracker", async () => {
    const names = await doctorNames({ providers: { tracker: "linear", linear: { workspace: "example", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "o/r" } } });
    expect(names.filter((name) => checkPlace(name).group === "Other")).toEqual(["linear"]);
    expect(checkPlace("linear")).toEqual({ group: "Other", label: "Linear" });
  });

  it.each([
    ["branch protection", "Safety", "Branch protection"],
    ["verify", "Safety", "Installed packages"],
    ["environments", "Safety", "Environments"],
    ["push", "Safety", "Push notifications"],
    ["gh", "Tools", "GitHub CLI"],
    ["job steps", "Jobs", "Job steps"],
    ["session sign-in", "GitHub", "Sign-in for sessions"],
    ["runtime cx", "AI runtime", "AI runtime cx"],
    ["setup checks", "Other", "Setup checks"],
    ["new thing", "Other", "new thing"],
    ["constructor", "Other", "constructor"],
  ])("places %s in %s as %s", (name, group, label) => {
    expect(checkPlace(name)).toEqual({ group, label });
  });
});
