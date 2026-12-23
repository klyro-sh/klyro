import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { checkPlace } from "../web/src/views/health-groups.js";
import { fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";

describe("the Health tab's groups", () => {
  it("has a group other than Other for each check of the default config", async () => {
    const paths = await tempPaths();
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
    });
    const names = checks.map((c) => c.name);
    // The two checks only a set root adds, and a runtime's.
    expect(names).toEqual(expect.arrayContaining(["klyro", "klyro command", "runtime claude-code"]));
    expect(names.filter((name) => checkPlace(name).group === "Other")).toEqual([]);
  });

  it.each([
    ["branch protection", "Safety", "Branch protection"],
    ["gh", "Tools", "GitHub CLI"],
    ["runtime cx", "AI runtime", "AI runtime cx"],
    ["setup checks", "Other", "Setup checks"],
    ["new thing", "Other", "new thing"],
    ["constructor", "Other", "constructor"],
  ])("places %s in %s as %s", (name, group, label) => {
    expect(checkPlace(name)).toEqual({ group, label });
  });
});
