import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { type CatalogInput, capabilitySettings, catalogProblem, effectiveCapabilitySettings, helperAgentChoices, helperAgentModels, missingHelperCapabilities, RUNTIME_CAPABILITY_SETS, RUNTIME_CATALOGS, RUNTIME_SESSION_ROLES, type RuntimeOf } from "../src/runtimes/catalog.js";
import { SESSION_ROLES } from "../src/runtimes/choices.js";
import { CLAUDE_CODE_CATALOG } from "../src/runtimes/claude-code/index.js";
import { resolveRuntime, RUNTIME_CAPABILITIES, RUNTIME_KINDS, type RuntimeCapability } from "../src/runtimes/index.js";

/** What a runtime without `helper-confinement` needs to run a manager's helper. */
const HELPER_CAPABILITIES: readonly RuntimeCapability[] = ["tool-limits", "file-deny-rules", "pre-tool-hook"];

const config = (raw: Record<string, unknown> = {}) => parseConfig({ timeZone: "UTC", ...raw });

/** A runtime id `fake` with one model, no effort levels, and no `auto-compact` or `remote-control`; any other id is claude-code. */
const fakeRuntimeOf = (fakeCapabilities: readonly RuntimeCapability[] = []): RuntimeOf => {
  return (id) =>
    id === "fake"
      ? { catalog: { models: ["m1"], acceptsOtherModels: false, effortLevels: [] }, capabilities: new Set(fakeCapabilities), sessionRoles: SESSION_ROLES }
      : { catalog: RUNTIME_CATALOGS["claude-code"], capabilities: RUNTIME_CAPABILITY_SETS["claude-code"], sessionRoles: SESSION_ROLES };
};

type Sessions = CatalogInput["sessions"];
type Role = Sessions["manager"];
const role = (own: Partial<Role> = {}, defaults: Pick<Role, "autoCompactPercent" | "remoteControl"> = { autoCompactPercent: null, remoteControl: "off" }): Role => ({
  runtime: null,
  model: null,
  effort: null,
  ...defaults,
  ...own,
});

/** catalogProblem on a config whose roles default as the schema does, with `fake` resolvable. */
const problem = (
  given: {
    defaultRuntime?: string;
    manager?: Partial<Role>;
    worker?: Partial<Role> & { small?: Partial<Sessions["worker"]["small"]> };
    triage?: Partial<Role>;
    "track-author"?: Partial<Role>;
    agents?: Record<string, string>;
    agentRuntimes?: Partial<Sessions["agentRuntimes"]>;
    inbox?: Partial<CatalogInput["inbox"]>;
  },
  runtimeOf: RuntimeOf = fakeRuntimeOf(),
) => catalogProblem(input(given, runtimeOf));

/** The input `problem` checks. */
const input = (given: Parameters<typeof problem>[0], runtimeOf: RuntimeOf): CatalogInput => {
  const { small, ...worker } = given.worker ?? {};
  return {
    defaultRuntime: given.defaultRuntime ?? "claude-code",
    sessions: {
      manager: role(given.manager, { autoCompactPercent: 50, remoteControl: "owner" }),
      worker: { ...role(worker), small: { model: null, effort: null, ...small } },
      triage: role(given.triage),
      "track-author": role(given["track-author"]),
      agents: given.agents ?? {},
      agentRuntimes: { ...config().sessions.agentRuntimes, ...given.agentRuntimes },
    },
    inbox: { blindPickModel: null, blindPickRuntime: null, ...given.inbox },
    runtimeOf,
  };
};

describe("runtime catalogs", () => {
  it("gives claude-code its catalog and capabilities, the same objects its runtime carries", () => {
    expect(RUNTIME_CATALOGS["claude-code"]).toEqual(CLAUDE_CODE_CATALOG);
    expect(resolveRuntime(config(), "claude-code").catalog).toBe(CLAUDE_CODE_CATALOG);
    expect(RUNTIME_CAPABILITY_SETS["claude-code"]).toEqual(resolveRuntime(config(), "claude-code").capabilities);
    expect([...RUNTIME_CAPABILITY_SETS["claude-code"]].sort()).toEqual(RUNTIME_CAPABILITIES.filter((c) => c !== "helper-confinement").sort());
  });

  it("gives each kind the session roles its runtime names, and every role when it names none", () => {
    const local = { server: "rec", model: "flint" };
    const runtimes = config({ runtimes: { codex: { kind: "codex" }, "local-pi": { kind: "local-pi", local } } });
    for (const kind of RUNTIME_KINDS) expect(RUNTIME_SESSION_ROLES[kind], kind).toEqual(resolveRuntime(runtimes, kind).sessionRoles ?? SESSION_ROLES);
    expect(RUNTIME_SESSION_ROLES).toEqual({ "claude-code": SESSION_ROLES, codex: ["worker"], "local-pi": SESSION_ROLES });
  });

  it("finds no problem in the default config", () => {
    expect(problem({})).toBeUndefined();
    expect(problem({ manager: { runtime: "fake" } })).toBeUndefined();
  });
});

describe("catalogProblem on a runtime with one model, no effort levels and neither capability", () => {
  it("refuses a model outside its list, as it takes no other", () => {
    expect(problem({ worker: { runtime: "fake", model: "m2" } })).toBe('sessions.worker.model: "m2" is not a model of runtime fake (m1)');
    expect(problem({ worker: { runtime: "fake", model: "m1" } })).toBeUndefined();
  });

  it("refuses any effort, saying it has none", () => {
    expect(problem({ worker: { runtime: "fake", effort: "high" } })).toBe('sessions.worker.effort: "high" is not an effort level of runtime fake (it has none)');
  });

  it("refuses a set auto-compact share, 50 on the worker too, since 50 is only the manager's default", () => {
    const message = "sessions.worker.autoCompactPercent: runtime fake cannot compact at a set share; set it to null";
    expect(problem({ worker: { runtime: "fake", autoCompactPercent: 40 } })).toBe(message);
    expect(problem({ worker: { runtime: "fake", autoCompactPercent: 50 } })).toBe(message);
    expect(problem({ manager: { runtime: "fake", autoCompactPercent: 40 } })).toBe("sessions.manager.autoCompactPercent: runtime fake cannot compact at a set share; set it to null");
  });

  it("refuses Remote Control other than off", () => {
    expect(problem({ worker: { runtime: "fake", remoteControl: "owner" } })).toBe("sessions.worker.remoteControl: runtime fake has no Remote Control; set it to off");
  });

  it("allows the manager's own defaults, 50 and owner", () => {
    expect(problem({ manager: { runtime: "fake" } })).toBeUndefined();
  });

  it("checks the triage's effort after its fallback to the manager's, naming the manager's key", () => {
    expect(problem({ triage: { runtime: "fake" }, manager: { effort: "high" } })).toBe('sessions.manager.effort: "high" is not an effort level of runtime fake (it has none)');
    expect(problem({ triage: { runtime: "fake", effort: "low" }, manager: { effort: "high" } })).toBe('sessions.triage.effort: "low" is not an effort level of runtime fake (it has none)');
  });

  it("checks the track author's own values on its runtime, right after the triage's, and never the manager's", () => {
    const author = (own: Partial<Role>, more: Parameters<typeof problem>[0] = {}) => problem({ ...more, "track-author": { runtime: "fake", ...own } });
    expect(author({ model: "opus" })).toBe('sessions.track-author.model: "opus" is not a model of runtime fake (m1)');
    expect(author({ effort: "low" })).toBe('sessions.track-author.effort: "low" is not an effort level of runtime fake (it has none)');
    expect(author({ autoCompactPercent: 40 })).toContain("sessions.track-author.autoCompactPercent: runtime fake");
    expect(author({ remoteControl: "owner" })).toContain("sessions.track-author.remoteControl: runtime fake");
    expect(author({ model: "m1" }, { manager: { model: "opus", effort: "high" } })).toBeUndefined();
    expect(author({ model: "opus" }, { triage: { effort: "bogus" } })).toContain("sessions.triage.effort");
    expect(author({ model: "opus" }, { inbox: { blindPickRuntime: "fake", blindPickModel: "x" } })).toContain("sessions.track-author.model");
  });

  it("checks a small worker against the worker's runtime, the worker's own model first", () => {
    expect(problem({ worker: { runtime: "fake", model: "m2" } })).toBe('sessions.worker.model: "m2" is not a model of runtime fake (m1)');
    expect(problem({ worker: { runtime: "fake", model: "m1", small: { model: "m2" } } })).toBe('sessions.worker.small.model: "m2" is not a model of runtime fake (m1)');
    expect(problem({ worker: { runtime: "fake", model: "m1", small: { effort: "low" } } })).toBe('sessions.worker.small.effort: "low" is not an effort level of runtime fake (it has none)');
  });

  it("checks the blind pick's model against its own runtime", () => {
    expect(problem({ inbox: { blindPickRuntime: "fake", blindPickModel: "m2" } })).toBe('inbox.blindPickModel: "m2" is not a model of runtime fake (m1)');
    expect(problem({ inbox: { blindPickModel: "m2" } })).toBeUndefined();
  });

  it("checks a helper agent's model against every runtime that runs helpers, naming the first by id order that lacks it", () => {
    const withHelpers = fakeRuntimeOf(["helper-agents"]);
    expect(problem({ manager: { runtime: "fake" }, agents: { "klyro-lookup": "haiku" } }, withHelpers)).toBe('sessions.agents.klyro-lookup: "haiku" is not a model of runtime fake (m1)');
    expect(problem({ manager: { runtime: "fake" }, agents: { "klyro-lookup": "m1" } }, withHelpers)).toBe(
      'sessions.agents.klyro-lookup: "m1" is not a model of runtime claude-code (haiku, sonnet, opus, fable)',
    );
    // Without helper-agents, fake is not asked: claude-code alone decides.
    expect(problem({ manager: { runtime: "fake" }, agents: { "klyro-lookup": "haiku" } })).toBeUndefined();
  });

  it("refuses every helper agent's model when no session role's runtime runs helpers", () => {
    expect(problem({ defaultRuntime: "fake", agents: { "klyro-lookup": "m1" } })).toBe("sessions.agents.klyro-lookup: no session role's runtime runs helper agents");
  });

  it("refuses a helper bound to a runtime that cannot hold it, naming the key, the id and what it lacks", () => {
    const agentRuntimes = { "klyro-code-reviewer": "fake" };
    for (const lacks of HELPER_CAPABILITIES) {
      const runtimeOf = fakeRuntimeOf(HELPER_CAPABILITIES.filter((c) => c !== lacks));
      expect(problem({ agentRuntimes }, runtimeOf)).toBe(`sessions.agentRuntimes.klyro-code-reviewer: runtime fake cannot run a helper agent: it lacks ${lacks}`);
    }
    expect(problem({ agentRuntimes })).toMatch(/it lacks tool-limits, file-deny-rules, pre-tool-hook$/);
    // A worker's need for os-sandbox is a check of the run.
    expect(problem({ agentRuntimes }, fakeRuntimeOf(HELPER_CAPABILITIES))).toBeUndefined();
  });

  it("checks and offers a bound helper's model from its own runtime only, and an unbound one's as before", () => {
    const runtimeOf = fakeRuntimeOf(HELPER_CAPABILITIES);
    const agentRuntimes = { "klyro-code-reviewer": "fake" };
    expect(problem({ agentRuntimes, agents: { "klyro-code-reviewer": "m1" } }, runtimeOf)).toBeUndefined();
    expect(problem({ agentRuntimes, agents: { "klyro-code-reviewer": "opus" } }, runtimeOf)).toBe('sessions.agents.klyro-code-reviewer: "opus" is not a model of runtime fake (m1)');
    expect(problem({ agentRuntimes, agents: { "klyro-lookup": "opus" } }, runtimeOf)).toBeUndefined();
    expect(problem({ agentRuntimes, agents: { "klyro-lookup": "m1" } }, runtimeOf)).toBe('sessions.agents.klyro-lookup: "m1" is not a model of runtime claude-code (haiku, sonnet, opus, fable)');
    const given = input({ agentRuntimes }, runtimeOf);
    expect(helperAgentModels(given, "klyro-code-reviewer")).toEqual(["m1"]);
    expect(helperAgentChoices(given, "klyro-code-reviewer").runtime).toBe("fake");
    for (const name of ["klyro-security-reviewer", "klyro-lookup"]) {
      expect(helperAgentChoices(given, name)).toEqual(helperAgentChoices(input({}, runtimeOf), name));
      expect(helperAgentModels(given, name)).toEqual(CLAUDE_CODE_CATALOG.models);
    }
  });

  it("takes any model for a helper bound to a runtime that accepts other models, and offers that on the pages", () => {
    const runtimeOf: RuntimeOf = (id) => ({ catalog: RUNTIME_CATALOGS[id === "cx" ? "codex" : "claude-code"], capabilities: RUNTIME_CAPABILITY_SETS[id === "cx" ? "codex" : "claude-code"], sessionRoles: SESSION_ROLES });
    const agents = { "klyro-code-reviewer": "gpt-5.5" };
    const bound = { "klyro-code-reviewer": "cx" };
    expect(problem({ agentRuntimes: bound, agents }, runtimeOf)).toBeUndefined();
    expect(problem({ agents }, runtimeOf)).toBe('sessions.agents.klyro-code-reviewer: "gpt-5.5" is not a model of runtime claude-code (haiku, sonnet, opus, fable). To unbind this helper, first run `klyro role set klyro-code-reviewer model default`');
    expect(helperAgentChoices(input({ agentRuntimes: bound }, runtimeOf), "klyro-code-reviewer")).toMatchObject({ runtime: "cx", models: [], acceptsOtherModels: true });
    // claude-code takes other models for a role, and none for a helper that is not bound.
    expect(helperAgentChoices(input({}, runtimeOf), "klyro-code-reviewer").acceptsOtherModels).toBe(false);
  });

  it("takes any model for a helper bound to a second Claude Code runtime, as for a role on it", () => {
    const runtimeOf: RuntimeOf = () => ({ catalog: RUNTIME_CATALOGS["claude-code"], capabilities: RUNTIME_CAPABILITY_SETS["claude-code"], sessionRoles: SESSION_ROLES });
    const agents = { "klyro-code-reviewer": "claude-new-model" };
    const bound = { "klyro-code-reviewer": "claude-second" };
    expect(problem({ agentRuntimes: bound, agents }, runtimeOf)).toBeUndefined();
    expect(helperAgentChoices(input({ agentRuntimes: bound }, runtimeOf), "klyro-code-reviewer")).toMatchObject({
      runtime: "claude-second", models: ["haiku", "sonnet", "opus", "fable"], acceptsOtherModels: true,
    });
    // Without the binding the same model is refused.
    expect(problem({ agents }, runtimeOf)).toContain('"claude-new-model" is not a model of runtime claude-code');
  });

  it("reports a role's model problem before its effort problem", () => {
    expect(problem({ worker: { runtime: "fake", model: "m2", effort: "high", autoCompactPercent: 40, remoteControl: "owner" } })).toBe('sessions.worker.model: "m2" is not a model of runtime fake (m1)');
  });

  it("reports the manager before the worker", () => {
    expect(problem({ defaultRuntime: "fake", manager: { effort: "high" }, worker: { model: "m2" } })).toBe('sessions.manager.effort: "high" is not an effort level of runtime fake (it has none)');
  });
});

describe("capabilitySettings", () => {
  it("gives what effectiveCapabilitySettings gives for the same settings and capabilities", () => {
    const loaded = { defaultRuntime: "fake", runtimes: {}, sessions: config({ sessions: { manager: { autoCompactPercent: 70 } } }).sessions };
    const cases: ReadonlyArray<readonly [readonly RuntimeCapability[], { autoCompactPercent: number | null; remoteControl: string }]> = [
      [[], { autoCompactPercent: null, remoteControl: "off" }],
      [["auto-compact"], { autoCompactPercent: 70, remoteControl: "off" }],
      [["remote-control"], { autoCompactPercent: null, remoteControl: "owner" }],
      [["auto-compact", "remote-control"], { autoCompactPercent: 70, remoteControl: "owner" }],
    ];
    for (const [capabilities, expected] of cases) {
      expect(capabilitySettings(loaded.sessions.manager, new Set(capabilities))).toEqual(expected);
      expect(effectiveCapabilitySettings(loaded, "manager", fakeRuntimeOf(capabilities))).toEqual(expected);
    }
  });
});

describe("effectiveCapabilitySettings", () => {
  it("drops auto-compact and Remote Control where the runtime lacks them", () => {
    const loaded = { defaultRuntime: "fake", runtimes: {}, sessions: config().sessions };
    expect(effectiveCapabilitySettings(loaded, "manager", fakeRuntimeOf())).toEqual({ autoCompactPercent: null, remoteControl: "off" });
  });

  it("keeps the configured values on claude-code", () => {
    const loaded = config({ sessions: { manager: { autoCompactPercent: 70 }, worker: { remoteControl: "owner" } } });
    expect(effectiveCapabilitySettings(loaded, "manager")).toEqual({ autoCompactPercent: 70, remoteControl: "owner" });
    expect(effectiveCapabilitySettings(loaded, "worker")).toEqual({ autoCompactPercent: null, remoteControl: "owner" });
  });
});

describe("missingHelperCapabilities", () => {
  it.each<[string, ReadonlySet<RuntimeCapability>, RuntimeCapability[], RuntimeCapability[]]>([
    ["claude-code", RUNTIME_CAPABILITY_SETS["claude-code"], [], []],
    ["codex", RUNTIME_CAPABILITY_SETS.codex, [], []],
    ["only tool-limits", new Set(["tool-limits"]), ["file-deny-rules", "pre-tool-hook"], ["file-deny-rules", "pre-tool-hook", "os-sandbox"]],
    ["only helper-confinement", new Set(["helper-confinement"]), ["tool-limits"], ["tool-limits"]],
    ["nothing", new Set(), ["tool-limits", "file-deny-rules", "pre-tool-hook"], ["tool-limits", "file-deny-rules", "pre-tool-hook", "os-sandbox"]],
  ])("%s", (_name, capabilities, manager, worker) => {
    expect(missingHelperCapabilities(capabilities)).toEqual(manager);
    expect(missingHelperCapabilities(capabilities, "manager")).toEqual(manager);
    expect(missingHelperCapabilities(capabilities, "worker")).toEqual(worker);
  });
});
