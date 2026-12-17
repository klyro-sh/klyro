/**
 * Pins what doctor's `github` and `branch protection` checks report, the
 * branch-protection.json they keep, the GitHub requests they send, and the
 * MCP errors of a failed sign-in or a paused read, as main does before
 * credentials, branch protection and the read cache move behind the code
 * host and tracker (klyro-sh/klyro#278). The golden files under
 * test/fixtures/state-278/golden/ were captured on main.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ContextDeps, mcpServices } from "../src/context.js";
import { type CheckResult, type DoctorDeps, formatReport, runDoctor } from "../src/doctor.js";
import type { Env, KlyroPaths } from "../src/paths.js";
import { SearchCache } from "../src/github/search-cache.js";
import { createMcpServer, type McpWriteServices } from "../src/mcp/server.js";
import { parseTicketRef } from "../src/refs.js";
import { parseGitHubRef } from "../src/github/refs.js";
import { trackKey } from "../src/tracks/service.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const GOLDEN = join(import.meta.dirname, "fixtures", "state-278", "golden");
const NOW = Date.UTC(2026, 11, 10, 12);
const SECRETS = ["test-token", "from-gh"];

const viewerBody = {
  data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } },
};

const allToolsWork = (program: string) => ({ code: 0, stdout: program === "claude" ? "2.1.336 (Claude Code)\n" : program === "tmux" ? "tmux 3.5a\n" : `${program} 1.0\nmore` });

/** `gh auth token`'s answer in each world; every other program works. */
type GhAnswer = { code: number; stdout?: string };

function runner(gh: GhAnswer | undefined) {
  return fakeRunner((program, args) => (program === "gh" && args[0] === "auth" && gh !== undefined ? gh : allToolsWork(program)));
}

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
}

const protectedRules = [
  { type: "pull_request", ruleset_id: 7, parameters: { required_approving_review_count: 1 } },
  { type: "required_status_checks", ruleset_id: 7, parameters: { required_status_checks: [{ context: "Tests" }] } },
];

/** As test/doctor.test.ts answers: o/r fully protected, o/lib without approvals or checks and admins bypassing. */
function fakeGitHub(graphql: { status: number; body: unknown } = { status: 200, body: viewerBody }) {
  const requests: Recorded[] = [];
  const answers: Record<string, { status: number; body: unknown }> = {
    "/repos/o/r": { status: 200, body: { default_branch: "main", permissions: { push: true } } },
    "/repos/o/r/rules/branches/main": { status: 200, body: protectedRules },
    "/repos/o/r/branches/main/protection": { status: 404, body: { message: "Branch not protected" } },
    "/repos/o/r/rulesets/7": { status: 200, body: { name: "main", bypass_actors: [] } },
    "/repos/o/lib": { status: 200, body: { default_branch: "trunk", permissions: { push: true } } },
    "/repos/o/lib/rules/branches/trunk": { status: 200, body: [] },
    "/repos/o/lib/branches/trunk/protection": {
      status: 200,
      body: { required_pull_request_reviews: { required_approving_review_count: 0 }, required_status_checks: null, enforce_admins: { enabled: false } },
    },
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ method: init?.method ?? "GET", path: url.pathname, authorization: new Headers(init?.headers).get("authorization") });
    const answer = url.pathname === "/graphql" ? graphql : (answers[url.pathname] ?? { status: 404, body: { message: "Not Found" } });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

/** Track o/r#1, whose kept read lists ticket o/lib#5. */
async function withTrack(paths: KlyroPaths, keptRead: boolean): Promise<void> {
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(join(paths.configDir, "tracks.json"), JSON.stringify({ version: 1, tracks: [{ ref: "o/r#1", addedAt: "2026-12-01T00:00:00.000Z", switches: {} }] }));
  if (!keptRead) return;
  const cache = new SearchCache({ dir: join(paths.cacheDir, "graphql"), clock: new FakeClock(), spacingMs: 0 });
  await cache.search(trackKey(parseTicketRef("o/r#1")), async () => ({ tickets: [{ ref: parseGitHubRef("o/lib#5") }] }));
}

interface DoctorWorld {
  readonly env: Env;
  readonly gh?: GhAnswer;
  readonly graphql?: { status: number; body: unknown };
}

const DOCTOR_WORLDS: Record<string, DoctorWorld> = {
  token: { env: { GITHUB_TOKEN: "test-token" } },
  gh: { env: {}, gh: { code: 0, stdout: "from-gh\n" } },
  "no-token": { env: {}, gh: { code: 1 } },
  timeout: { env: {}, gh: { code: 124 } },
  "bad-credentials": { env: { GITHUB_TOKEN: "test-token" }, graphql: { status: 401, body: { message: "Bad credentials" } } },
};

let stderr: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
});

function spyStderr(): void {
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
}

function expectNoSecret(text: string): void {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

describe("credentials golden run", () => {
  it("reports doctor's github and branch protection checks as main does", async () => {
    spyStderr();
    const doctor: Record<string, CheckResult[]> = {};
    for (const [name, world] of Object.entries(DOCTOR_WORLDS)) {
      const paths = await tempPaths();
      await withTrack(paths, true);
      const gh = fakeGitHub(world.graphql);
      const deps: DoctorDeps = {
        env: world.env,
        paths,
        run: runner(world.gh).run,
        platform: "darwin",
        nodeVersion: "v26.13.1",
        github: { fetch: gh.fetch, throttle: false },
        now: NOW,
      };
      const results = (await runDoctor(deps)).filter((r) => r.name === "github" || r.name === "branch protection");
      doctor[name] = results;
      expectNoSecret(JSON.stringify(results));
      expectNoSecret(formatReport(results));
      const kept = await readFile(join(paths.cacheDir, "branch-protection.json"), "utf8").catch(() => "");
      expectNoSecret(kept);

      if (name === "token") {
        await expect(`${JSON.stringify(JSON.parse(kept), null, 2)}\n`).toMatchFileSnapshot(join(GOLDEN, "branch-protection.json"));
        // The two checks run at once, so the requests are sorted: their order between checks is not behaviour.
        const sorted = [...gh.requests].sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
        await expect(`${JSON.stringify(sorted, null, 2)}\n`).toMatchFileSnapshot(join(GOLDEN, "requests.json"));
        // The token appears only as each request's authorization.
        expectNoSecret(JSON.stringify(gh.requests.map((r) => ({ ...r, authorization: null }))));
        const protection = results.find((r) => r.name === "branch protection");
        expect(protection?.detail).toContain("o/lib trunk: pull requests need no approval, no status check is required, admins");
        expect(protection?.fixes?.map((f) => ("label" in f ? f.label : undefined))).toContain("Keep the bypass");
      }
      if (name === "no-token") {
        expect(results.find((r) => r.name === "github")).toMatchObject({
          status: "fail",
          detail: "No GitHub token: set GITHUB_TOKEN, or sign in with `gh auth login`.",
        });
        expect(results.find((r) => r.name === "branch protection")).toMatchObject({ status: "warn", detail: "not checked: no GitHub token" });
      }
    }
    await expect(`${JSON.stringify(doctor, null, 2)}\n`).toMatchFileSnapshot(join(GOLDEN, "doctor.json"));
    expectNoSecret(stderr.join(""));
  });

  it("answers MCP track_show with main's error codes", async () => {
    spyStderr();
    const rejecting: McpWriteServices = {
      addFinding: () => Promise.reject(new Error("no writes in this test")),
      addFriction: () => Promise.reject(new Error("no writes in this test")),
    };
    const worlds: Record<string, { env: Env; gh?: GhAnswer; pause?: boolean }> = {
      "no-token": { env: {}, gh: { code: 1 } },
      timeout: { env: {}, gh: { code: 124 } },
      "rate-limited": { env: { GITHUB_TOKEN: "t" }, pause: true },
    };
    const errors: Record<string, unknown> = {};
    for (const [name, world] of Object.entries(worlds)) {
      const paths = await tempPaths();
      await withTrack(paths, false);
      if (world.pause === true) {
        await mkdir(join(paths.cacheDir, "graphql"), { recursive: true });
        await writeFile(join(paths.cacheDir, "graphql", "github-pause.json"), JSON.stringify({ at: Date.UTC(2027, 0, 1) }));
      }
      const gh = fakeGitHub();
      const deps: ContextDeps = { env: world.env, paths, run: runner(world.gh).run, clock: new FakeClock(), github: { fetch: gh.fetch, throttle: false } };
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createMcpServer({ ...mcpServices(deps), ...rejecting }).connect(serverSide);
      const client = new Client({ name: "test", version: "0" });
      await client.connect(clientSide);
      const result = (await client.callTool({ name: "track_show", arguments: { track: "o/r#1" } })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(result.isError).toBe(true);
      expectNoSecret(JSON.stringify(result));
      errors[name] = (JSON.parse(result.content[0]?.text ?? "{}") as { error: unknown }).error;
      if (name === "rate-limited") expect(gh.requests).toEqual([]);
      await client.close();
    }
    await expect(`${JSON.stringify(errors, null, 2)}\n`).toMatchFileSnapshot(join(GOLDEN, "mcp.json"));
    expectNoSecret(stderr.join(""));
  });
});
