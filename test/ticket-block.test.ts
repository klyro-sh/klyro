/**
 * Creating a track or a ticket on no track, and adding a "blocked by" link on GitHub, and `klyro ticket
 * block` (klyro-sh/klyro#698). test/tracker-contract.ts holds what every
 * tracker does, and test/linear.test.ts what is Linear's own.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { createGitHubClient } from "../src/github/client.js";
import { TICKET_BLOCK_MANAGER_ONLY } from "../src/owner-only.js";
import { parseTicketRef } from "../src/refs.js";
import { Refusal } from "../src/refusal.js";
import { createTrackers } from "../src/tracker/registry.js";
import { StatusConflictError, TicketWriteUnconfirmedError } from "../src/tracker/tracker.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** The GitHub tracker over the fake; `answer` may answer a request in its place. */
function github(answer: (method: string, path: string) => Response | undefined = () => undefined) {
  const gh = new FakeGitHub();
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${pathname}`);
    return answer(method, pathname) ?? gh.fetch(input, init);
  }) as typeof fetch;
  const tracker = createTrackers(createGitHubClient({ outgoing: undefined, token: "t", fetch: fetcher, throttle: false, onWarn: () => {} })).github;
  return { gh, calls, tracker };
}

const writes = (gh: FakeGitHub) => gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql");
const T = parseTicketRef("o/r#2");
const B = parseTicketRef("o/r#3");

describe.each(["createTrack", "createUnlinked"] as const)("%s on GitHub", (create) => {
  const REPO = { owner: "o", repo: "r" };
  const CREATE = "POST /repos/o/r/issues";
  const on = (call: string, response: () => Response) => github((method, path) => (`${method} ${path}` === call ? response() : undefined));

  it.each<[string, () => Response]>([
    ["a 500", () => Response.json({ message: "zz" }, { status: 500 })],
    ["an answer that is cut short", () => Response.json({ number: 7 }, { status: 201 })],
    ["a lost connection", () => {
      throw new TypeError("fetch failed");
    }],
  ])("sends its create request once on %s, and says the write is unconfirmed", async (_, response) => {
    const { calls, tracker } = on(CREATE, response);
    await expect(tracker[create](REPO, "t", "b")).rejects.toBeInstanceOf(TicketWriteUnconfirmedError);
    expect(calls.filter((call) => call === CREATE)).toHaveLength(1);
  });

  it("gives GitHub's own error for a refusal", async () => {
    const { calls, tracker } = on(CREATE, () => Response.json({ message: "zz" }, { status: 403 }));
    await expect(tracker[create](REPO, "t", "b")).rejects.toMatchObject({ name: "HttpError", status: 403 });
    expect(calls.filter((call) => call === CREATE)).toHaveLength(1);
  });

  it.each([["read", "GET"], ["creation", "POST"]])("gives GitHub's own error for a failed label %s, and creates no issue", async (_, method) => {
    const { calls, tracker } = on(`${method} /repos/o/r/labels`, () => Response.json({ message: "zz" }, { status: 403 }));
    await expect(tracker[create](REPO, "t", "b")).rejects.toMatchObject({ name: "HttpError", status: 403 });
    expect(calls).not.toContain(CREATE);
  });
});

describe("addBlocker on GitHub", () => {
  /** The ticket o/r#2 and o/r#3, and 100 more issues to fill a page of links. */
  function pair(answer?: Parameters<typeof github>[0]) {
    const w = github(answer);
    w.gh.addIssue("o/r#2");
    w.gh.addIssue("o/r#3");
    const page = Array.from({ length: 100 }, (_, i) => `o/r#${i + 1000}`);
    return { ...w, fill: () => page.map((ref) => (w.gh.addIssue(ref), ref)) };
  }

  it("links two tickets of different repos by the blocker's id, not its number", async () => {
    const { gh, tracker } = pair();
    const blocker = gh.addIssue("other/lib#5");
    expect(await tracker.addBlocker(T, parseTicketRef("other/lib#5"))).toBe(true);
    expect(gh.issue("o/r#2").blockedBy).toEqual(["other/lib#5"]);
    expect(FakeGitHub.idOf(blocker)).not.toBe(5);
    expect(writes(gh)).toMatchObject([{ path: "/repos/o/r/issues/2/dependencies/blocked_by", body: { issue_id: FakeGitHub.idOf(blocker) } }]);
  });

  it("sends no write for a link that is there, also on the second page", async () => {
    const { gh, tracker, fill } = pair();
    gh.issue("o/r#2").blockedBy = ["o/r#3"];
    expect(await tracker.addBlocker(T, B)).toBe(false);
    gh.issue("o/r#2").blockedBy = [...fill(), "o/r#3"];
    expect(await tracker.addBlocker(T, B)).toBe(false);
    expect(writes(gh)).toEqual([]);
  });

  it("refuses the reverse of a link on the second page, with no write", async () => {
    const { gh, tracker, fill } = pair();
    gh.issue("o/r#3").blockedBy = [...fill(), "o/r#2"];
    await expect(tracker.addBlocker(T, B)).rejects.toThrow(Refusal);
    expect(writes(gh)).toEqual([]);
  });

  it("refuses a pull request as the ticket or as the blocker, with no write", async () => {
    const { gh, tracker } = pair();
    gh.addPull("o/r#12");
    const pull = parseTicketRef("o/r#12");
    await expect(tracker.addBlocker(pull, B)).rejects.toBeInstanceOf(StatusConflictError);
    await expect(tracker.addBlocker(T, pull)).rejects.toBeInstanceOf(StatusConflictError);
    expect(writes(gh)).toEqual([]);
  });

  it("answers true when the write failed and the link is there on the second read", async () => {
    const { gh, tracker } = pair();
    gh.failAddBlocker = "lost";
    expect(await tracker.addBlocker(T, B)).toBe(true);
    expect(writes(gh)).toHaveLength(1);
  });

  it("throws the write's error when the link is not there, or the second read fails", async () => {
    const LINKS = "/repos/o/r/issues/2/dependencies/blocked_by";
    const gone = pair();
    gone.gh.failAddBlocker = "refused";
    await expect(gone.tracker.addBlocker(T, B)).rejects.toMatchObject({ status: 422 });

    let wrote = false;
    const unread = pair((method, path) => {
      if (path !== LINKS) return undefined;
      if (method === "POST") wrote = true;
      return wrote && method === "GET" ? Response.json({ message: "zz" }, { status: 403 }) : undefined;
    });
    unread.gh.failAddBlocker = "refused";
    await expect(unread.tracker.addBlocker(T, B)).rejects.toMatchObject({ status: 422 });
    expect(unread.calls.filter((call) => call === `GET ${LINKS}`)).toHaveLength(2);
  });
});

describe("klyro ticket block", () => {
  /** Track o/r#1 with o/r#2 and o/r#3 on it, and o/r#9 on no track. */
  async function world() {
    const gh = new FakeGitHub();
    const paths = await tempPaths();
    gh.addIssue("o/r#1", { subIssues: ["o/r#2", "o/r#3"] });
    for (const ref of ["o/r#2", "o/r#3", "o/r#9", "other/lib#5"]) gh.addIssue(ref);
    const klyro = async (env: Record<string, string>, ...args: string[]): Promise<string> => {
      let out = "";
      const program = buildProgram({
        env: { GITHUB_TOKEN: "fake-test-token", ...env },
        paths,
        run: fakeRunner(() => undefined).run,
        out: (text) => void (out += text),
        fail: () => {},
        interactive: async () => 0,
        github: { fetch: gh.fetch, throttle: false },
        clock: new FakeClock(),
      });
      await program.parseAsync(["node", "klyro", ...args]);
      return out;
    };
    await klyro({}, "track", "add", "o/r#1");
    const before = writes(gh).length;
    const block = (ticket: string, by: string, env: Record<string, string> = {}) => klyro(env, "ticket", "block", ticket, "--by", by);
    return { gh, paths, block, written: () => writes(gh).slice(before) };
  }

  it("says that it added the link, and that it was there already", async () => {
    const w = await world();
    expect(await w.block("o/r#2", "o/r#3")).toBe("o/r#2 is now blocked by o/r#3.\n");
    expect(await w.block("o/r#2", "o/r#3")).toBe("o/r#2 was already blocked by o/r#3.\n");
    expect(w.written()).toHaveLength(1);
  });

  it("says that a closed blocker holds nothing", async () => {
    const w = await world();
    w.gh.issue("o/r#3").state = "CLOSED";
    expect(await w.block("o/r#2", "o/r#3")).toBe("o/r#2 is now blocked by o/r#3. o/r#3 is closed, so it holds nothing.\n");
    expect(await w.block("o/r#2", "o/r#3")).toBe("o/r#2 was already blocked by o/r#3. o/r#3 is closed, so it holds nothing.\n");
  });

  it("takes a blocker in another repo and on no track", async () => {
    const w = await world();
    expect(await w.block("o/r#2", "other/lib#5")).toBe("o/r#2 is now blocked by other/lib#5.\n");
    expect(w.gh.issue("o/r#2").blockedBy).toEqual(["other/lib#5"]);
  });

  it("refuses a closed ticket, and one on no track here, with nothing written", async () => {
    const w = await world();
    w.gh.issue("o/r#2").state = "CLOSED";
    await expect(w.block("o/r#2", "o/r#3")).rejects.toThrow("o/r#2 is closed; only an open ticket is blocked");
    await expect(w.block("o/r#9", "o/r#3")).rejects.toThrow("o/r#9 is on no track");
    w.gh.addIssue("o/r#8", { subIssues: ["o/r#9"] });
    await expect(w.block("o/r#9", "o/r#3")).rejects.toThrow("o/r#9 is on o/r#8, which is not a track here");
    expect(w.written()).toEqual([]);
  });

  it("refuses two tickets of different trackers before it reads either", async () => {
    const w = await world();
    const team = "11111111-1111-4111-8111-111111111111";
    await mkdir(dirname(w.paths.configFile), { recursive: true });
    await writeFile(w.paths.configFile, JSON.stringify({ providers: { linear: { workspace: "example", prefix: "APP", team, repo: "o/r" } } }));
    const requests = w.gh.requests.length;
    for (const [ticket, by] of [["o/r#2", "linear:example:o/r:APP-42"], ["linear:example:o/r:APP-42", "o/r#2"]] as const) {
      const error = await w.block(ticket, by).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Refusal);
      expect((error as Error).message).toContain("are on different trackers");
    }
    expect(w.gh.requests.length).toBe(requests);
  });

  it("runs for a manager", async () => {
    const w = await world();
    expect(await w.block("o/r#2", "o/r#3", { KLYRO_ROLE: "manager", KLYRO_SESSION: "klyro-manager-a" })).toContain("is now blocked by");
  });

  it.each(["worker", "triage"])("refuses a %s before it reads a ref or signs in", async (role) => {
    const w = await world();
    const requests = w.gh.requests.length;
    for (const ticket of ["o/r#2", "no ref"]) {
      const error = await w.block(ticket, "o/r#3", { KLYRO_ROLE: role, KLYRO_SESSION: `klyro-${role}-a` }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Refusal);
      expect((error as Error).message).toBe(TICKET_BLOCK_MANAGER_ONLY);
    }
    expect(w.gh.requests.length).toBe(requests);
  });
});
