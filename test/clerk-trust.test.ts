import { mkdirSync, writeFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type KlyroConfig, parseConfig } from "../src/config.js";
import { Inbox } from "../src/decisions/inbox.js";
import type { Decision } from "../src/decisions/model.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionError, DecisionStore } from "../src/decisions/store.js";
import type { NewEvent } from "../src/events/bus.js";
import { StatusConflictError } from "../src/tracker/tracker.js";
import { JOBS } from "../src/install.js";
import { Clerk, type ClerkReport } from "../src/pipeline/clerk.js";
import { repoTrustDecisionId, repoTrustQuestion, standingApproval } from "../src/pipeline/repo-trust.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { TRUST_RETRY_MS, trustDecisionId } from "../src/pipeline/trust.js";
import { activityFile } from "../src/sessions/activity.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { SessionService, type TmuxHost } from "../src/sessions/service.js";
import type { NamedKey, NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { parseGitHubRef } from "../src/github/refs.js";
import { unwrap } from "../src/markdown-lines.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { type RuntimeKind, type RuntimeScreen, SESSION_SCREENS } from "../src/runtimes/index.js";
import { KEY_MAY_BE_SENT } from "../src/sessions/service.js";
import { plainScreen } from "../src/sessions/screen-redact.js";
import { trustScreen } from "./fixtures/codex/screens-0.180.0.js";
import { FakeClock, tempDir } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const FIXED_FOLDER = "/tmp/klyro-trust-fixture";
const ON_NO = " ❯ No, exit\n   Yes, I trust this folder";
const ON_TRUST = "   No, exit\n ❯ Yes, I trust this folder";
const W = "klyro-worker-o-r-2-abcdef";
const W3 = "klyro-worker-o-r-3-123456";
const M = "klyro-manager-o-r-1";
const TRACK = "o/r#1";
const TICKET = "o/r#2";
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

let fixture = "";
beforeAll(async () => {
  fixture = await readFile(join(import.meta.dirname, "fixtures", "claude-code", "trust-prompt-2.1.346.txt"), "utf8");
});

/** A fake tmux with one screen per session; `Down` moves the cursor to the trust option unless `stuck` is set. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession>();
  readonly screens = new Map<string, string>();
  readonly keys: string[] = [];
  stuck = false;
  beforeKey: (() => Promise<void>) | undefined;
  /** Throws after a key is recorded, as a tmux that fails once the key went out. */
  failKey: Error | undefined;
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "" });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async sendKey(): Promise<void> {}
  async sendNamedKey(name: string, key: NamedKey): Promise<void> {
    await this.beforeKey?.();
    this.keys.push(`${name} ${key}`);
    if (this.failKey !== undefined) throw this.failKey;
    if (key === "Down" && !this.stuck) this.screens.set(name, (this.screens.get(name) ?? "").replace(ON_NO, ON_TRUST));
  }
  async capture(name: string): Promise<string> {
    return this.screens.get(name) ?? "";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
  keysOf(name: string): string[] {
    return this.keys.filter((k) => k.startsWith(`${name} `)).map((k) => k.slice(name.length + 1));
  }
}

interface WorldOptions {
  readonly home?: string;
  readonly folderTrust?: string[];
  /** The config the sessions run on; unset, the default one. */
  readonly config?: KlyroConfig;
  /** The state folder; unset, a new one. */
  readonly stateDir?: string;
  /** Each session's screen as the sessions read it, and as the clerk does; unset, that of the kind on its record. */
  readonly screens?: { readonly service: (record: SessionRecord) => RuntimeScreen; readonly clerk: (record: SessionRecord) => RuntimeScreen };
}

async function world(options: WorldOptions = {}) {
  const config = options.config ?? parseConfig({});
  const dir = await tempDir();
  const stateDir = options.stateDir ?? join(dir, "state");
  await mkdir(stateDir, { recursive: true });
  const projects = join(dir, "projects");
  const clock = new FakeClock();
  const registry = new SessionRegistry(join(stateDir, "sessions.json"), { clock });
  const tmux = new FakeTmux();
  const svc = new SessionService({
    tmux,
    workspaces: { ensureWorktree: async () => ({ repoDir: "", path: "", branch: "" }), removeWorktree: async () => {} },
    registry,
    config,
    stateDir,
    clock,
    env: { CLAUDE_CONFIG_DIR: dirname(projects), KLYRO_STATE_DIR: stateDir },
    home: options.home ?? "/home/owner",
    ...(options.screens === undefined ? {} : { screens: options.screens.service }),
  });
  const tracks = new TrackRegistry(join(dir, "tracks.json"));
  await tracks.add(parseTicketRef(TRACK), new Date(clock.now()));
  const store = new DecisionStore({ dir: join(stateDir, "decisions"), clock });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
  const key = new SoftAuthenticator();
  await signer.register(key.register(await signer.registrationOptions()) as never);
  const inbox = new Inbox({
    store,
    passkeys,
    registry: tracks,
    events: { append: async () => [] as never, read: async () => [] },
    blindPick: async () => ({ state: "failed", error: "not in tests" }),
    url: "http://localhost:6767/inbox",
    now: () => clock.now(),
  });
  const posts: Array<{ fresh?: boolean; clerk?: boolean }> = [];
  /** Throws on the next `acted` call when set, then clears itself. */
  const failActed: { error?: Error; onThrow?: () => void } = {};
  const storeView = Object.create(store) as DecisionStore;
  storeView.acted = async (id: string, chosen: string) => {
    const error = failActed.error;
    if (error !== undefined) {
      delete failActed.error;
      failActed.onThrow?.();
      throw error;
    }
    return store.acted(id, chosen);
  };
  const inboxView = {
    post: (input: unknown, options: { fresh?: boolean; clerk?: boolean } = {}) => {
      posts.push(options);
      return inbox.post(input, options);
    },
    viewOf: (d: Decision) => inbox.viewOf(d),
    store: storeView,
    url: inbox.url,
  };
  const stops: Array<{ name: string; keepWorktree: boolean }> = [];
  const holds: Array<{ ref: string; status: string; from: readonly string[] | undefined }> = [];
  const fail: { stop?: Error; hold?: Error; append?: Error } = {};
  const sessions = {
    list: () => svc.list(),
    trustProblems: svc.trustProblems.bind(svc),
    answerTrust: svc.answerTrust.bind(svc),
    readScreen: svc.readScreen.bind(svc),
    send: svc.send.bind(svc),
    restart: svc.restart.bind(svc),
    compact: svc.compact.bind(svc),
    endUnproven: svc.endUnproven.bind(svc),
    stop: async (name: string, options: { keepWorktree?: boolean } = {}) => {
      stops.push({ name, keepWorktree: options.keepWorktree === true });
      if (fail.stop !== undefined) throw fail.stop;
      tmux.sessions.delete(name);
      await registry.remove(name);
      return {} as never;
    },
  };
  const state = new ClerkStateStore(join(stateDir, "clerk.json"));
  /** Every event the clerk appended, with its track. */
  const appended: Array<NewEvent & { track: string }> = [];
  const clerk = (dryRun = false) =>
    new Clerk({
      budgetGuardPercent: 20,
      tracks: {
        readTrustedConversation: () => Promise.reject(new Error("not in tests")),
        read: async () => {
          throw new Error("not in tests");
        },
        readTicket: async () => {
          throw new Error("not in tests");
        },
        readBrief: async () => {
          throw new Error("not in tests");
        },
        readResult: async () => {
          throw new Error("not in tests");
        },
        setStatus: async (ref: TicketRef, status, options = {}) => {
          holds.push({ ref: formatTicketRef(ref), status, from: options.from });
          if (fail.hold !== undefined) throw fail.hold;
        },
      },
      registry: tracks,
      sessions,
      events: {
        append: async (track: TicketRef, events: readonly NewEvent[]) => {
          if (fail.append !== undefined) throw fail.append;
          for (const event of events) appended.push({ track: formatTicketRef(track), ...event });
          return [] as never;
        },
        read: async () => [],
        cursor: async () => 0,
      },
      pulls: {
        linked: async () => [],
        merge: async () => {},
        closeIssue: async () => {},
        body: async () => "",
        viewer: async () => {
          throw new Error("offline");
        },
      },
      state,
      stateDir,
      clock,
      dryRun,
      inbox: inboxView,
      ...(options.screens === undefined ? {} : { screens: options.screens.clerk }),
      ...(options.folderTrust === undefined ? {} : { gates: { ...parseConfig({}).gates, folderTrust: options.folderTrust } }),
    });
  const run = (dryRun = false): Promise<ClerkReport> => clerk(dryRun).run();

  const prompt = (folder: string) => fixture.replace(FIXED_FOLDER, folder);
  /** Starts a session at the clean prompt for its own folder. */
  const add = async (name: string, record: Partial<SessionRecord> & Pick<SessionRecord, "role" | "ref">, options: { folder?: string } = {}) => {
    const cwd = options.folder ?? (await tempDir());
    await mkdir(cwd, { recursive: true });
    const full: SessionRecord = { name, cwd, startedAt: new Date(clock.now() - MIN).toISOString(), ...record };
    await registry.put(full);
    tmux.sessions.set(name, { name, alive: true, createdAt: "" });
    tmux.screens.set(name, prompt(cwd));
    return full;
  };
  const worker = (options: { folder?: string; record?: Partial<SessionRecord> } = {}) =>
    add(
      W,
      {
        role: "worker",
        ref: TICKET,
        track: TRACK,
        worktree: { repoDir: join(stateDir, "repos", "o", "r"), path: options.folder ?? "", branch: "klyro/2" },
        ...options.record,
      },
      options,
    );
  const manager = (options: { folder?: string } = {}) => add(M, { role: "manager", ref: TRACK }, options);
  const idOf = (r: SessionRecord, folder = r.cwd) => trustDecisionId({ session: r.name, startedAt: r.startedAt, folder });

  /** The owner's passkey-signed answer, given on the page. */
  const sign = async (id: string, chosen: string) => {
    const decision = await store.get(id);
    const options = await signer.answerOptions(decision, chosen, "");
    const signature = await signer.verifyAnswer(decision, chosen, "", key.sign(options) as never);
    return store.answer(id, { chosen, by: "page", signature });
  };
  /** One passkey signature over several trust decisions, given on the page. */
  const signBatch = async (ids: readonly string[], chosen: string) => {
    const decisions = await Promise.all(ids.map((id) => store.get(id)));
    const options = await signer.batchOptions(decisions, chosen);
    const entries = decisions.map((d) => ({ id: d.posted.id, digest: d.digest }));
    return inbox.answerBatch({ entries, chosen, by: "page", assertion: key.sign(options) as never }, signer);
  };
  /** A second worker, for o/r#3. */
  const worker3 = () =>
    add(W3, { role: "worker", ref: "o/r#3", track: TRACK, worktree: { repoDir: join(stateDir, "repos", "o", "r"), path: "", branch: "klyro/3" } });
  const file = (id: string) => join(stateDir, "decisions", `${id}.json`);
  /** Writes an answer straight into the decision file. */
  const forge = async (id: string, answer: Record<string, unknown>) => {
    const json = JSON.parse(await readFile(file(id), "utf8"));
    await writeFile(file(id), JSON.stringify({ ...json, status: "answered", answer: { note: "", at: new Date(clock.now()).toISOString(), by: "page", ...answer } }));
  };
  const decisionFiles = async () => (await readdir(join(stateDir, "decisions")).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();

  /** Sets a ticket in clerk.json as the clerk last read it; `null` removes it. */
  const ticket = async (ref: string, entry: { track?: string; status?: string; closed?: boolean } | null = {}) => {
    const current = await state.read();
    if (entry === null) delete current.tickets[ref.toLowerCase()];
    else current.tickets[ref.toLowerCase()] = { track: TRACK, status: "working", closed: false, ciPending: false, ...entry };
    await state.write(current, clock.now());
  };
  /** Posts the standing approval for `repo` and signs `standing`; returns its id and end. */
  const approve = async (repo = "o/r", options: { fresh?: boolean } = {}) => {
    const { decision } = await inbox.post(repoTrustQuestion(repo, TRACK, clock.now()), { clerk: true, ...options });
    const id = decision.posted.id;
    await sign(id, "standing");
    return { id, expiresAt: decision.posted.repoTrust?.expiresAt ?? "" };
  };
  /** Klyro's worktree for `owner/repo#n` under this state directory. */
  const wt = (owner: string, repo: string, n: number) => join(stateDir, "worktrees", owner, repo, String(n));
  /** A worker at the prompt for `ref`, its folder Klyro's worktree for it unless given. */
  const workerFor = (name: string, ref: string, options: { folder?: string; track?: string; kind?: SessionRecord["kind"] } = {}) => {
    const parsed = parseGitHubRef(ref);
    const folder = options.folder ?? wt(parsed.owner, parsed.repo, parsed.number);
    return add(
      name,
      { role: "worker", ref, track: options.track ?? TRACK, worktree: { repoDir: join(stateDir, "repos", parsed.owner, parsed.repo), path: folder, branch: `klyro/${parsed.number}` }, ...(options.kind !== undefined ? { kind: options.kind } : {}) },
      { folder },
    );
  };

  return { dir, stateDir, appended, ticket, approve, wt, workerFor, projects, clock, registry, tmux, svc, tracks, store, inbox, state, run, posts, failActed, stops, holds, fail, prompt, worker, worker3, manager, idOf, sign, signBatch, forge, file, decisionFiles };
}

type World = Awaited<ReturnType<typeof world>>;

async function writeActivity(w: World, name: string, event: string, at = w.clock.now()) {
  const file = activityFile(w.stateDir, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ event, at: new Date(at).toISOString() }));
}

async function writeTranscript(w: World, cwd: string) {
  const folder = join(w.projects, projectFolderName(cwd));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "s.jsonl"), "{}\n");
}

describe("posting a trust decision", () => {
  it("asks once for a worker and once for a manager, with every text of the brief", async () => {
    const w = await world();
    const wr = await w.worker();
    const mr = await w.manager();
    await w.run();
    const open = await w.store.list({ status: "open" });
    expect(open.map((d) => d.posted.id).sort()).toEqual([w.idOf(wr), w.idOf(mr)].sort());
    const ofWorker = await w.store.get(w.idOf(wr));
    expect(ofWorker.posted).toEqual({
      id: w.idOf(wr),
      track: TRACK,
      ticket: TICKET,
      session: "clerk",
      kind: "approval",
      askFirst: "trust-folder",
      important: false,
      trust: { session: W, role: "worker", folder: wr.cwd, startedAt: wr.startedAt },
      question: `Trust \`${wr.cwd}\` for worker o/r#2?`,
      why: `Claude Code stopped \`${W}\` at its folder-trust prompt; it does nothing until the folder is trusted, and only you decide that.`,
      evidence: [
        { fact: `The screen shows Claude Code's folder-trust prompt for \`${wr.cwd}\`.`, source: `klyro session peek ${W}` },
        { fact: `\`${wr.cwd}\` is Klyro's worktree for o/r#2 on branch klyro/2, from the clone repos/o/r.`, source: "Klyro's session record (sessions.json)" },
        { fact: `\`${wr.cwd}\` has no .claude/settings.json, .claude/settings.local.json or .mcp.json.`, source: `files in ${wr.cwd}` },
      ],
      options: [
        {
          id: "trust",
          label: "Trust this folder",
          effect: `Klyro's clerk checks the prompt again and presses "Yes, I trust this folder" in ${W}; Claude Code may then load this folder's project settings and hooks.`,
          example: "The worker starts on o/r#2 within a few minutes.",
        },
        {
          id: "dont-trust",
          label: "Don't trust it",
          effect: `Klyro's clerk stops ${W}, keeps its worktree, and moves o/r#2 from working to held.`,
          example: "o/r#2 shows as held until you set it back to ready.",
        },
      ],
      recommended: "trust",
      recommendedBecause: "It is the worktree Klyro made for this ticket from its own clone.",
      meanwhile: "The session waits at the prompt and keeps its slot.",
    });
    const ofManager = await w.store.get(w.idOf(mr));
    expect(ofManager.posted).toEqual({
      id: w.idOf(mr),
      track: TRACK,
      session: "clerk",
      kind: "approval",
      askFirst: "trust-folder",
      important: false,
      trust: { session: M, role: "manager", folder: mr.cwd, startedAt: mr.startedAt },
      question: `Trust \`${mr.cwd}\` for the manager of o/r#1?`,
      why: `Claude Code stopped \`${M}\` at its folder-trust prompt; it does nothing until the folder is trusted, and only you decide that.`,
      evidence: [
        { fact: `The screen shows Claude Code's folder-trust prompt for \`${mr.cwd}\`.`, source: `klyro session peek ${M}` },
        { fact: `\`${mr.cwd}\` is Klyro's manager folder for o/r#1 under the state directory.`, source: "Klyro's session record (sessions.json)" },
        { fact: `\`${mr.cwd}\` has no .claude/settings.json, .claude/settings.local.json or .mcp.json.`, source: `files in ${mr.cwd}` },
      ],
      options: [
        {
          id: "trust",
          label: "Trust this folder",
          effect: `Klyro's clerk checks the prompt again and presses "Yes, I trust this folder" in ${M}; Claude Code may then load this folder's project settings and hooks.`,
          example: "The manager of o/r#1 starts within a few minutes.",
        },
        {
          id: "dont-trust",
          label: "Don't trust it",
          effect: `Klyro's clerk stops ${M}; nothing starts it again until you do.`,
          example: "You look at the folder, then start the manager again with klyro session start manager o/r#1.",
        },
      ],
      recommended: "trust",
      recommendedBecause: "It is Klyro's own manager folder under the state directory; it holds no repository code.",
      meanwhile: "The session waits at the prompt and keeps its slot.",
    });
    expect(w.posts).toEqual([{ clerk: true }, { clerk: true }]);
    await w.run();
    expect(await w.decisionFiles()).toEqual([`${w.idOf(wr)}.json`, `${w.idOf(mr)}.json`].sort());
    expect(w.tmux.keys).toEqual([]);
  });

  const refused: Array<[string, (w: World) => Promise<void>]> = [
    ["the folder line shows another folder", async (w) => {
      const r = await w.worker();
      w.tmux.screens.set(W, w.prompt("/other/path"));
      expect(r.cwd).not.toBe("/other/path");
    }],
    ["the folder line is cut short", async (w) => {
      const r = await w.worker();
      w.tmux.screens.set(W, w.prompt(`${r.cwd.slice(0, 10)}…`));
    }],
    ["an activity record stop is dated after startedAt", async (w) => {
      await w.worker();
      await writeActivity(w, W, "stop");
    }],
    ["a transcript in the session's project folder is newer than startedAt", async (w) => {
      const r = await w.worker();
      await writeTranscript(w, r.cwd);
    }],
    ["a numbered menu shows below the prompt", async (w) => {
      const r = await w.worker();
      w.tmux.screens.set(W, `${w.prompt(r.cwd).trimEnd()}\n Do you want to proceed?\n ❯ 1. Yes\n`);
    }],
    ["the session is the triage session", async (w) => {
      const cwd = await tempDir();
      await w.registry.put({ name: "klyro-triage", role: "triage", ref: "friction", cwd, startedAt: new Date(w.clock.now() - MIN).toISOString() });
      w.tmux.sessions.set("klyro-triage", { name: "klyro-triage", alive: true, createdAt: "" });
      w.tmux.screens.set("klyro-triage", w.prompt(cwd));
    }],
    ["the worker's ticket is closed", async (w) => {
      await w.worker();
      const state = await w.state.read();
      state.tickets[TICKET] = { track: TRACK, status: "working", closed: true, ciPending: false };
      await w.state.write(state, w.clock.now());
    }],
    ["the worker has no worktree", async (w) => {
      await w.worker({ record: { worktree: undefined } });
    }],
    ["the worker's ticket is on no registered track", async (w) => {
      await w.worker({ record: { track: "o/r#9" } });
    }],
    ["the question would pass 300 characters", async (w) => {
      const folder = join(await tempDir(), "f".repeat(250), "g".repeat(40));
      await w.worker({ folder });
    }],
  ];
  it.each(refused)("posts nothing when %s", async (_what, arrange) => {
    const w = await world();
    await arrange(w);
    const sessions = await w.svc.list();
    expect(sessions.map((s) => s.state)).toEqual(["needs-trust"]);
    await w.run();
    expect(await w.decisionFiles()).toEqual([]);
    expect(w.tmux.keys).toEqual([]);
  });

  it("asks again as <id>-2 after the first question was withdrawn", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.store.withdraw(id, "for the test");
    await w.run();
    expect((await w.store.get(`${id}-2`)).status).toBe("open");
  });

  it("names the project config files the folder holds, a symlink included, without reading them", async () => {
    const w = await world();
    const folder = await tempDir();
    await mkdir(join(folder, ".claude"), { recursive: true });
    await writeFile(join(folder, ".claude", "settings.local.json"), "{}");
    await symlink(join(folder, "nowhere.json"), join(folder, ".mcp.json"));
    const r = await w.worker({ folder });
    await w.run();
    const evidence = (await w.store.get(w.idOf(r))).posted.evidence;
    expect(evidence[2]).toEqual({ fact: `Trusting \`${folder}\` lets Claude Code load its project settings: .claude/settings.local.json, .mcp.json.`, source: `files in ${folder}` });
  });

  it("asks for the folder's real path when the screen shows that one", async () => {
    const w = await world();
    const real = await tempDir();
    const link = join(await tempDir(), "link");
    await symlink(real, link);
    const r = await w.worker({ folder: link });
    const shown = await import("node:fs/promises").then((fs) => fs.realpath(link));
    w.tmux.screens.set(W, w.prompt(shown));
    await w.run();
    const id = w.idOf(r, shown);
    expect((await w.store.get(id)).posted.trust?.folder).toBe(shown);
  });

  it("asks again after a fresh question was withdrawn, past an acted one", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    await w.run();
    w.tmux.screens.set(W, w.prompt(r.cwd));
    await w.run();
    expect((await w.store.get(`${id}-2`)).status).toBe("open");
    await w.store.withdraw(`${id}-2`, "the session left the trust prompt");
    w.posts.length = 0;
    const report = await w.run();
    expect((await w.store.get(`${id}-3`)).status).toBe("open");
    expect(w.posts).toEqual([{ clerk: true, fresh: true }]);
    expect(report.actions).toContain(`ask in the inbox whether to trust ${r.cwd} for ${W}`);
    const quiet = await w.run();
    expect(quiet.actions).toEqual([]);
  });

  it("asks again with fresh after a trust answer whose key was sent, and presses nothing", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect((await w.state.read()).trust[id]?.sent).toBeDefined();
    // Claude Code drew the prompt again, cursor on No, exit.
    w.tmux.screens.set(W, w.prompt(r.cwd));
    w.posts.length = 0;
    await w.run();
    expect((await w.store.get(`${id}-2`)).status).toBe("open");
    expect(w.posts).toEqual([{ clerk: true, fresh: true }]);
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
  });

  it("asks nothing new after a don't-trust answer, while the stop keeps failing", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    await w.sign(w.idOf(r), "dont-trust");
    w.fail.stop = new Error("tmux is gone");
    for (let i = 0; i < 3; i++) await w.run();
    expect(await w.decisionFiles()).toEqual([`${w.idOf(r)}.json`]);
    expect(w.stops.length).toBe(3);
  });
});

describe("acting on a trust answer", () => {
  it("marks it acted on before the first key, presses Down then Enter, records sent, and never presses twice", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    const actedAtKey: boolean[] = [];
    w.tmux.beforeKey = async () => void actedAtKey.push((await w.store.get(id)).acted?.chosen === "trust");
    // clerk.json is written as soon as sent is set, not only at the end of the run.
    let writesWithSent = 0;
    const write = w.state.write.bind(w.state);
    w.state.write = async (state, now) => {
      if (state.trust[id]?.sent !== undefined) writesWithSent += 1;
      return write(state, now);
    };
    const report = await w.run();
    expect(actedAtKey).toEqual([true, true]);
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect(report.actions).toContain(`press "Yes, I trust this folder" in ${W} (${id})`);
    // The screen still shows the prompt, its cursor on the trust option: no note says that nobody is asked.
    expect(report.notes.filter((n) => n.includes(W))).toEqual([]);
    expect((await w.state.read()).trust[id]?.sent).toBe(w.clock.now());
    expect(writesWithSent).toBe(2);
    w.tmux.screens.set(W, w.prompt(r.cwd));
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
  });

  async function actedWithoutKey() {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    // A run that marked it and stopped before any key.
    await w.store.acted(id, "trust");
    return { w, r, id };
  }

  it("presses again within the retry window only, while no key was sent and the session never left the prompt", async () => {
    const early = await actedWithoutKey();
    early.w.clock.advance(9 * MIN);
    await early.w.run();
    expect(early.w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);

    const late = await actedWithoutKey();
    late.w.clock.advance(11 * MIN);
    await late.w.run();
    expect(late.w.tmux.keysOf(W)).toEqual([]);

    const left = await actedWithoutKey();
    left.w.tmux.screens.set(W, "> working on it\n");
    await left.w.run();
    expect((await left.w.state.read()).trust[left.id]?.left).toBeDefined();
    left.w.tmux.screens.set(W, left.w.prompt(left.r.cwd));
    left.w.clock.advance(9 * MIN);
    await left.w.run();
    expect(left.w.tmux.keysOf(W)).toEqual([]);

    const lost = await actedWithoutKey();
    const state = await lost.w.state.read();
    state.trust = {};
    await lost.w.state.write(state, lost.w.clock.now());
    lost.w.clock.advance(MIN);
    await lost.w.run();
    expect(lost.w.tmux.keysOf(W)).toEqual([]);
  });

  it("records sent when answerTrust failed after Down, and not when its lock was held", async () => {
    const moved = await world();
    const r = await moved.worker();
    await moved.run();
    const id = moved.idOf(r);
    await moved.sign(id, "trust");
    moved.tmux.stuck = true;
    const report = await moved.run();
    expect(moved.tmux.keysOf(W)).toEqual(["Down"]);
    expect((await moved.state.read()).trust[id]?.sent).toBeDefined();
    expect(report.notes).toContainEqual(expect.stringMatching(new RegExp(`^${id}: the folder-trust prompt was not answered \\(.*the cursor may now be on`)));

    const locked = await world();
    const lr = await locked.worker();
    await locked.run();
    const lid = locked.idOf(lr);
    await locked.sign(lid, "trust");
    await writeFile(join(locked.stateDir, `trust-${W}.lock`), `${process.pid}\n`);
    const second = await locked.run();
    expect(locked.tmux.keys).toEqual([]);
    expect((await locked.state.read()).trust[lid]?.sent).toBeUndefined();
    expect(second.notes).toContain(`${lid}: the folder-trust prompt was not answered (${W}'s folder-trust prompt is already being answered)`);
  });

  it("does not act on an unsigned trust answer, even where the track turned signatures off", async () => {
    const w = await world();
    await w.tracks.setSwitch(parseTicketRef(TRACK), "requireSignature", "false");
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.forge(id, { chosen: "trust" });
    const report = await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect((await w.store.get(id)).acted).toBeUndefined();
    expect(report.notes).toContain(`${id}: the answer is not signed (no signature); Klyro does not act on it`);
  });

  it("does not act on an unsigned or copied don't-trust answer", async () => {
    const unsigned = await world();
    const r = await unsigned.worker();
    await unsigned.run();
    await unsigned.forge(unsigned.idOf(r), { chosen: "dont-trust" });
    const report = await unsigned.run();
    expect(report.notes).toContain(`${unsigned.idOf(r)}: the answer is not signed (no signature); Klyro does not act on it`);

    const copied = await world();
    const cr = await copied.worker();
    const mr = await copied.manager();
    await copied.run();
    const other = await copied.sign(copied.idOf(mr), "dont-trust");
    const raw = JSON.parse(await readFile(copied.file(copied.idOf(mr)), "utf8"));
    await copied.forge(copied.idOf(cr), raw.answer);
    // The manager's own answer is acted on; the worker's copy is not.
    expect(other.answer?.signature).toBeDefined();
    const second = await copied.run();
    expect(second.notes).toContainEqual(expect.stringMatching(new RegExp(`^${copied.idOf(cr)}: the answer is not signed \\((?!no signature).+\\); Klyro does not act on it$`)));
    for (const w of [unsigned, copied]) {
      expect(w.stops.filter((s) => s.name === W)).toEqual([]);
      expect(w.holds).toEqual([]);
      expect((await w.store.get(w.idOf(w === unsigned ? r : cr))).acted).toBeUndefined();
    }
  });

  it("withdraws an unsigned answer at the clean prompt, and asks again as <id>-2 on the next run", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.forge(id, { chosen: "trust" });
    const report = await w.run();
    expect((await w.store.get(id)).withdrawn?.reason).toBe("the answer is not signed");
    expect(report.actions).toContain(`withdraw ${id}: the answer is not signed`);
    await expect(w.store.get(`${id}-2`)).rejects.toThrow(/no decision/);
    await w.run();
    expect((await w.store.get(`${id}-2`)).status).toBe("open");
    expect(w.tmux.keys).toEqual([]);
  });

  it("does nothing when the answer changed while it was marked, and acts on the new answer next run", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    const message = `${id} is now answered "dont-trust", not "trust"; read it again`;
    w.failActed.error = new DecisionError(message);
    // The session exits in the same run.
    w.failActed.onThrow = () => w.tmux.sessions.set(W, { name: W, alive: false, createdAt: "" });
    const report = await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect(report.notes).toContain(`${id}: ${message}`);
    const after = await w.store.get(id);
    expect(after.status).toBe("answered");
    expect(after.acted).toBeUndefined();
    await w.sign(id, "dont-trust");
    await w.run();
    expect((await w.store.get(id)).acted?.chosen).toBe("dont-trust");
    expect(w.stops).toEqual([{ name: W, keepWorktree: true }]);

    const d = await world();
    const dr = await d.worker();
    await d.run();
    await d.sign(d.idOf(dr), "dont-trust");
    d.failActed.error = new DecisionError(`${d.idOf(dr)} is now answered "trust", not "dont-trust"; read it again`);
    await d.run();
    expect(d.stops).toEqual([]);
    expect(d.holds).toEqual([]);
  });

  it("does not take a signed answer copied from another trust decision", async () => {
    const w = await world();
    const wr = await w.worker();
    const mr = await w.manager();
    await w.run();
    await w.sign(w.idOf(mr), "trust");
    const raw = JSON.parse(await readFile(w.file(w.idOf(mr)), "utf8"));
    await w.forge(w.idOf(wr), raw.answer);
    const report = await w.run();
    expect(w.tmux.keysOf(W)).toEqual([]);
    expect(report.notes).toContainEqual(expect.stringMatching(new RegExp(`^${w.idOf(wr)}: the answer is not signed \\((?!no signature).+\\); Klyro does not act on it$`)));
  });

  it("acts only on an id the session's own trust gives", async () => {
    const w = await world();
    const r = await w.worker();
    const base = w.idOf(r);
    const trust = { session: W, role: "worker" as const, folder: r.cwd, startedAt: r.startedAt };
    const otherId = trustDecisionId({ ...trust, session: M });
    const posted = (id: string) => ({
      id,
      track: TRACK,
      ticket: TICKET,
      session: "clerk",
      kind: "approval",
      askFirst: "trust-folder",
      trust,
      question: "Trust it?",
      why: "w",
      evidence: [{ fact: "f", source: "s" }],
      options: [
        { id: "trust", label: "Trust this folder", effect: "e", example: "x" },
        { id: "dont-trust", label: "Don't trust it", effect: "e", example: "x" },
      ],
      recommended: "trust",
      recommendedBecause: "b",
      meanwhile: "m",
    });
    for (const id of [otherId, `${base}-x`, `${base}-01`]) {
      await w.store.post(posted(id));
      await w.sign(id, "trust");
    }
    const report = await w.run();
    expect(w.tmux.keys).toEqual([]);
    for (const id of [otherId, `${base}-x`, `${base}-01`]) {
      expect(report.notes).toContain(`${id}: its id does not match the session it names; Klyro does not act on it`);
      expect((await w.store.get(id)).acted).toBeUndefined();
    }

    const ok = await world();
    const okr = await ok.worker();
    const okBase = ok.idOf(okr);
    await ok.store.post({ ...posted(`${okBase}-2`), trust: { ...trust, folder: okr.cwd, startedAt: okr.startedAt } });
    await ok.sign(`${okBase}-2`, "trust");
    const okReport = await ok.run();
    expect(ok.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect(okReport.notes.filter((n) => n.includes("does not match"))).toEqual([]);
  });

  it("does not press for a session restarted under the same name, and asks the new one on its own", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    const t2 = new Date(w.clock.now()).toISOString();
    w.clock.advance(1000);
    await w.registry.put({ ...r, startedAt: t2 });
    const report = await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect((await w.store.get(id)).withdrawn?.reason).toBe("the session ended or was restarted");
    expect(report.actions).toContain(`withdraw ${id}: the session ended or was restarted`);
    const fresh = w.idOf({ ...r, startedAt: t2 });
    expect(fresh).not.toBe(id);
    expect((await w.store.get(fresh)).status).toBe("open");
  });

  it("withdraws a signed trust answer when the cursor is not on No, exit", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    w.tmux.screens.set(W, w.prompt(r.cwd).replace(ON_NO, ON_TRUST));
    await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect((await w.store.get(id)).withdrawn?.reason).toBe('the cursor is not on "No, exit"');
  });

  it("does not press when the screen now names another folder", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    w.tmux.screens.set(W, w.prompt("/somewhere/else"));
    await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect((await w.store.get(id)).withdrawn?.reason).toBe("the folder line no longer matches");
  });
});

describe("a batch-signed trust answer", () => {
  it("presses Down then Enter in each session, and marks each acted on", async () => {
    const w = await world();
    const a = await w.worker();
    const b = await w.worker3();
    await w.run();
    await w.signBatch([w.idOf(a), w.idOf(b)], "trust");
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect(w.tmux.keysOf(W3)).toEqual(["Down", "Enter"]);
    for (const r of [a, b]) expect((await w.store.get(w.idOf(r))).acted?.chosen).toBe("trust");
  });

  it("checks each session on its own: presses the first, and withdraws the one whose screen names another folder", async () => {
    const w = await world();
    const a = await w.worker();
    const b = await w.worker3();
    await w.run();
    await w.signBatch([w.idOf(a), w.idOf(b)], "trust");
    w.tmux.screens.set(W3, w.prompt("/somewhere/else"));
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect(w.tmux.keysOf(W3)).toEqual([]);
    expect((await w.store.get(w.idOf(b))).withdrawn?.reason).toBe("the folder line no longer matches");
  });

  it("stops a worker on a batch-signed don't-trust answer, keeps its worktree and holds its ticket once", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    await w.signBatch([w.idOf(r)], "dont-trust");
    await w.run();
    expect(w.stops).toEqual([{ name: W, keepWorktree: true }]);
    expect(w.holds).toEqual([{ ref: TICKET, status: "held", from: ["working"] }]);
    expect(w.tmux.keys).toEqual([]);
  });

  it("does not act on a batch signature copied into a decision the batch does not name", async () => {
    const w = await world();
    const a = await w.worker();
    const b = await w.worker3();
    const m = await w.manager();
    await w.run();
    await w.signBatch([w.idOf(b), w.idOf(m)], "trust");
    const raw = JSON.parse(await readFile(w.file(w.idOf(b)), "utf8"));
    await w.forge(w.idOf(a), raw.answer);
    const report = await w.run();
    expect(w.tmux.keysOf(W)).toEqual([]);
    expect(report.notes).toContain(`${w.idOf(a)}: the answer is not signed (the batch does not name this decision); Klyro does not act on it`);
  });
});

describe("a don't-trust answer", () => {
  it("stops a worker, keeps its worktree and holds its ticket; stops a manager and holds nothing", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "dont-trust");
    const report = await w.run();
    expect(w.stops).toEqual([{ name: W, keepWorktree: true }]);
    expect(w.holds).toEqual([{ ref: TICKET, status: "held", from: ["working"] }]);
    expect((await w.store.get(id)).acted?.chosen).toBe("dont-trust");
    expect(report.actions).toEqual(
      expect.arrayContaining([`stop ${W} (${id}: you chose not to trust its folder)`, `hold ${TICKET} (${id}: you chose not to trust its folder)`]),
    );
    expect(w.tmux.keys).toEqual([]);

    const m = await world();
    const mr = await m.manager();
    await m.run();
    await m.sign(m.idOf(mr), "dont-trust");
    await m.run();
    expect(m.stops).toEqual([{ name: M, keepWorktree: true }]);
    expect(m.holds).toEqual([]);
  });

  it("never holds a ticket a later worker reclaimed after clerk.json lost a don't-trust entry", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "dont-trust");
    await w.run();
    expect(w.holds).toHaveLength(1);
    const state = await w.state.read();
    state.trust = {};
    await w.state.write(state, w.clock.now());
    w.clock.advance(60 * MIN);
    await w.run();
    expect(w.holds).toHaveLength(1);
    expect(w.stops).toHaveLength(1);
    expect((await w.state.read()).trust[id]?.held).toBeDefined();
  });

  it("prunes a finished don't-trust entry by its answer time, and never holds the ticket again", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    w.clock.advance(5 * DAY);
    await w.sign(id, "dont-trust");
    await w.run();
    expect(w.holds).toHaveLength(1);
    expect((await w.state.read()).trust[id]?.at).toBe(w.clock.now());
    w.clock.advance(31 * DAY);
    await w.run();
    w.clock.advance(MIN);
    await w.run();
    expect((await w.state.read()).trust[id]).toBeUndefined();
    expect(w.holds).toHaveLength(1);
  });

  it("rebuilds a lost entry for an acted don't-trust answer, and never for an acted trust answer", async () => {
    const lostDont = await world();
    const r = await lostDont.worker();
    await lostDont.run();
    const id = lostDont.idOf(r);
    await lostDont.sign(id, "dont-trust");
    const acted = await lostDont.store.acted(id, "dont-trust");
    lostDont.clock.advance(60 * MIN);
    const state = await lostDont.state.read();
    state.trust = {};
    await lostDont.state.write(state, lostDont.clock.now());
    await lostDont.run();
    expect((await lostDont.state.read()).trust[id]?.at).toBe(Date.parse(acted.acted!.at));
    expect(lostDont.stops).toEqual([{ name: W, keepWorktree: true }]);
    expect(lostDont.holds).toEqual([{ ref: TICKET, status: "held", from: ["working"] }]);
    expect(lostDont.tmux.keys).toEqual([]);

    const lostTrust = await world();
    const tr = await lostTrust.worker();
    await lostTrust.run();
    const tid = lostTrust.idOf(tr);
    await lostTrust.sign(tid, "trust");
    await lostTrust.store.acted(tid, "trust");
    const ts = await lostTrust.state.read();
    ts.trust = {};
    await lostTrust.state.write(ts, lostTrust.clock.now());
    await lostTrust.run();
    expect((await lostTrust.state.read()).trust[tid]).toBeUndefined();
    expect(lostTrust.tmux.keys).toEqual([]);
  });

  it("tries a failed stop again without holding twice, and counts a ticket no longer working as held", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    await w.sign(w.idOf(r), "dont-trust");
    w.fail.stop = new Error("busy");
    const first = await w.run();
    expect(first.notes).toContain(`${W}: could not be stopped (busy); tried again next run`);
    delete w.fail.stop;
    await w.run();
    expect(w.stops.length).toBe(2);
    expect(w.holds.length).toBe(1);
    await w.run();
    expect(w.stops.length).toBe(2);
    expect(w.holds.length).toBe(1);

    const c = await world();
    const cr = await c.worker();
    await c.run();
    await c.sign(c.idOf(cr), "dont-trust");
    c.fail.hold = new StatusConflictError("o/r#2 is review, not working");
    await c.run();
    const entry = (await c.state.read()).trust[c.idOf(cr)];
    expect(entry?.held).toBeDefined();
    expect(entry?.stopped).toBeDefined();
    await c.run();
    await c.run();
    expect(c.holds.length).toBe(1);
    expect(c.stops.length).toBe(1);
  });
});

describe("closing stale trust decisions", () => {
  it.each([
    ["the session is running", async (w: World) => void w.tmux.screens.set(W, "> working on it\n"), "the session left the trust prompt"],
    ["the session is gone", async (w: World) => void w.tmux.sessions.delete(W), "the session ended or was restarted"],
    [
      "the registry holds a new start",
      async (w: World) => {
        const r = await w.registry.get(W);
        await w.registry.put({ ...r!, startedAt: new Date(w.clock.now()).toISOString() });
      },
      "the session ended or was restarted",
    ],
    [
      "Klyro saw the session past the prompt",
      async (w: World) => {
        const r = await w.registry.get(W);
        await w.registry.markLeftTrust(W, r!.startedAt, new Date(w.clock.now()).toISOString());
      },
      "the session has had a turn or shows another menu",
    ],
    ["a newer transcript is in its project folder", async (w: World) => writeTranscript(w, (await w.registry.get(W))!.cwd), "the session has had a turn or shows another menu"],
    [
      "another menu shows",
      // Above the prompt block: only (f) fails; text below the footer would fail (d) first.
      async (w: World) => void w.tmux.screens.set(W, ` Do you want to proceed?\n ❯ 1. Yes\n${w.tmux.screens.get(W)!}`),
      "the session has had a turn or shows another menu",
    ],
  ])("withdraws an open decision when %s", async (_what, change, reason) => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await change(w);
    const report = await w.run();
    expect((await w.store.get(id)).withdrawn?.reason).toBe(reason);
    expect(report.actions).toContain(`withdraw ${id}: ${reason}`);
    expect(w.tmux.keys).toEqual([]);
  });

  it("withdraws an answered, unsigned one the same way", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    await w.forge(id, { chosen: "trust" });
    w.tmux.screens.set(W, ` Do you want to proceed?\n ❯ 1. Yes\n${w.prompt(r.cwd)}`);
    await w.run();
    expect((await w.store.get(id)).withdrawn?.reason).toBe("the session has had a turn or shows another menu");
  });

  it("keeps an open one whose cursor is on the trust option, with a note", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    const id = w.idOf(r);
    w.tmux.screens.set(W, w.prompt(r.cwd).replace(ON_NO, ON_TRUST));
    const report = await w.run();
    expect((await w.store.get(id)).status).toBe("open");
    expect(report.notes).toContain(`${id}: the cursor is not on "No, exit"`);
  });
});

describe("a dry run", () => {
  it("posts and presses nothing, and lists what it would", async () => {
    const w = await world();
    const r = await w.worker();
    const dry = await w.run(true);
    expect(await w.decisionFiles()).toEqual([]);
    expect(dry.actions).toContain(`would ask in the inbox whether to trust ${r.cwd} for ${W}`);
    await w.run();
    const id = w.idOf(r);
    await w.sign(id, "trust");
    const again = await w.run(true);
    expect(w.tmux.keys).toEqual([]);
    expect((await w.store.get(id)).acted).toBeUndefined();
    expect(again.actions).toContain(`would press "Yes, I trust this folder" in ${W} (${id})`);
  });
});

describe("clerk.json trust entries", () => {
  it("drops entries older than 30 days, and reads a file written before them as empty", async () => {
    const w = await world();
    const state = await w.state.read();
    expect(state.trust).toEqual({});
    state.trust = {
      old: { at: w.clock.now() - 31 * 24 * 60 * MIN, session: W, startedAt: "2026-11-01T00:00:00.000Z" },
      kept: { at: w.clock.now() - MIN, session: W, startedAt: "2026-12-10T11:59:00.000Z" },
    };
    await w.state.write(state, w.clock.now());
    expect(Object.keys((await w.state.read()).trust)).toEqual(["kept"]);
    const file = join(w.stateDir, "clerk.json");
    const { trust: _gone, ...before } = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify(before));
    expect((await w.state.read()).trust).toEqual({});
  });

  it("allows one retry within one clerk period", () => {
    expect(TRUST_RETRY_MS).toBe(JOBS.find((j) => j.name === "clerk")!.intervalSeconds! * 1000);
  });
});

describe("a standing folder-trust approval", () => {
  /** A world with the worker for o/r#2 at the prompt in its own worktree, its ticket working, and an active approval. */
  async function used(options: { home?: string } = {}) {
    const w = await world(options);
    const approval = await w.approve();
    await w.ticket(TICKET);
    const r = await w.worker({ folder: w.wt("o", "r", 2) });
    return { w, r, ...approval };
  }

  /** After one clerk run: no key, one per-folder trust decision for the session, no repo-trust-used event. */
  async function fallsBack(w: World, r: SessionRecord): Promise<ClerkReport> {
    const report = await w.run();
    expect(w.tmux.keysOf(r.name)).toEqual([]);
    const asked = await w.store.get(w.idOf(r));
    expect(asked.posted.askFirst).toBe("trust-folder");
    expect(w.appended.filter((e) => e.type === "repo-trust-used")).toEqual([]);
    return report;
  }

  it("Used: presses in the worker's own session, reports it once, and never presses twice", async () => {
    const home = await tempDir();
    const { w, r, id, expiresAt } = await used({ home });
    const report = await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect((await w.store.list()).filter((d) => d.posted.id.startsWith("trust-"))).toEqual([]);
    expect(report.actions).toContain(`press "Yes, I trust this folder" in ${W} (standing approval ${id} for o/r)`);
    const events = w.appended.filter((e) => e.type === "repo-trust-used");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ track: TRACK, ticket: TICKET, session: W });
    expect(events[0]?.detail).toContain(r.cwd);
    expect(events[0]?.detail).toContain(id);
    expect(events[0]?.detail).toContain(expiresAt);
    const entry = (await w.state.read()).trust[`standing-${w.idOf(r)}`];
    expect(entry?.standing).toBe(id);
    expect(entry?.sent).toBe(w.clock.now());
    // No Claude Code file is written.
    await expect(access(join(home, ".claude.json"))).rejects.toThrow();
    await expect(access(join(r.cwd, ".claude"))).rejects.toThrow();
    await expect(access(join(r.cwd, ".mcp.json"))).rejects.toThrow();
    // The same screen again: no second standing press; a per-folder question instead.
    w.tmux.screens.set(W, w.prompt(r.cwd));
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect((await w.store.get(w.idOf(r))).status).toBe("open");
    expect(w.appended.filter((e) => e.type === "repo-trust-used")).toHaveLength(1);
  });

  it("Cursor moved: records the key sent and reports it, then asks per folder", async () => {
    const { w, r } = await used();
    w.tmux.stuck = true;
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down"]);
    expect((await w.state.read()).trust[`standing-${w.idOf(r)}`]?.sent).toBeDefined();
    const moved = w.appended.filter((e) => e.type === "repo-trust-used");
    expect(moved).toHaveLength(1);
    expect(moved[0]?.detail).toContain("the prompt may still be open");
    expect(moved[0]?.detail).not.toContain("the clerk trusted");
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down"]);
    expect((await w.store.list()).filter((d) => d.posted.id.startsWith("trust-")).map((d) => d.posted.id)).toEqual([w.idOf(r)]);
  });

  it("Error before any key: tries once more, then asks per folder", async () => {
    const { w, r, id } = await used();
    const lock = join(w.stateDir, `trust-${W}.lock`);
    await writeFile(lock, `${process.pid}\n`);
    const first = await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect(await w.decisionFiles()).toEqual([`${id}.json`]);
    expect(first.notes.some((n) => n.includes(`the standing approval ${id} was not used`))).toBe(true);
    const entry = (await w.state.read()).trust[`standing-${w.idOf(r)}`];
    expect(entry?.standingFailed).toBeDefined();
    expect(entry?.sent).toBeUndefined();
    await rm(lock);
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);

    const again = await used();
    await writeFile(join(again.w.stateDir, `trust-${W}.lock`), `${process.pid}\n`);
    await again.w.run();
    const second = await again.w.run();
    expect(again.w.tmux.keys).toEqual([]);
    expect(second.notes.some((n) => n.includes("was not used again"))).toBe(true);
    expect((await again.w.store.list()).filter((d) => d.posted.id.startsWith("trust-")).map((d) => d.posted.id)).toEqual([again.w.idOf(again.r)]);
  });

  it("Expiry: presses a minute before the end, and at the end withdraws the approval and asks per folder", async () => {
    const before = await world();
    const a = await before.approve();
    await before.ticket(TICKET);
    before.clock.time = Date.parse(a.expiresAt) - MIN;
    await before.ticket(TICKET);
    await before.worker({ folder: before.wt("o", "r", 2) });
    await before.run();
    expect(before.tmux.keysOf(W)).toEqual(["Down", "Enter"]);

    const at = await world();
    const b = await at.approve();
    at.clock.time = Date.parse(b.expiresAt);
    await at.ticket(TICKET);
    const r = await at.worker({ folder: at.wt("o", "r", 2) });
    const report = await fallsBack(at, r);
    expect(report.actions).toContain(`withdraw ${b.id}: expired at ${b.expiresAt}`);
    const withdrawn = await at.store.get(b.id);
    expect(withdrawn.status).toBe("withdrawn");
    expect(withdrawn.withdrawn?.reason).toBe(`expired at ${b.expiresAt}`);
  });

  it("Expiry keeps the owner's ask-each-time answer", async () => {
    const { w, r, id, expiresAt } = await used();
    await w.sign(id, "ask-each-time");
    w.clock.time = Date.parse(expiresAt);
    await w.ticket(TICKET);
    const report = await fallsBack(w, r);
    expect((await w.store.get(id)).status).toBe("answered");
    expect(report.actions.some((a) => a.includes(`withdraw ${id}`))).toBe(false);
    expect(report.notes.some((n) => n.includes(`${id}: could not be withdrawn`))).toBe(false);
  });

  it("Re-ask after revoke: the withdrawn approval covers nothing, the newly signed one does", async () => {
    const w = await world();
    const { decision } = await w.inbox.post(repoTrustQuestion("o/r", TRACK, w.clock.now()), { clerk: true });
    const id = decision.posted.id;
    await w.sign(id, "standing");
    await w.store.withdraw(id, "revoked by the owner (klyro repo-trust revoke)");
    const next = await w.inbox.post(repoTrustQuestion("o/r", TRACK, w.clock.now()), { clerk: true, fresh: true });
    expect(next.decision.posted.id).toBe(`${id}-2`);
    await w.ticket("o/r#3");
    const r3 = await w.workerFor(W3, "o/r#3");
    await fallsBack(w, r3);
    await w.sign(`${id}-2`, "standing");
    await w.ticket("o/r#4");
    const w4 = "klyro-worker-o-r-4-654321";
    await w.workerFor(w4, "o/r#4");
    const report = await w.run();
    expect(w.tmux.keysOf(w4)).toEqual(["Down", "Enter"]);
    expect(report.actions).toContain(`press "Yes, I trust this folder" in ${w4} (standing approval ${id}-2 for o/r)`);
  });

  it("Revoked: falls back after a revoke, a signed ask-each-time answer, and a plain withdraw", async () => {
    for (const end of [
      (w: World, id: string) => w.store.withdraw(id, "revoked by the owner (klyro repo-trust revoke)"),
      (w: World, id: string) => w.sign(id, "ask-each-time"),
      (w: World, id: string) => w.store.withdraw(id, "x"),
    ]) {
      const { w, r, id } = await used();
      await end(w, id);
      await fallsBack(w, r);
    }
  });

  it("Not signed: an unsigned answer and one with a copied signature cover nothing", async () => {
    const unsigned = await world();
    const { decision } = await unsigned.inbox.post(repoTrustQuestion("o/r", TRACK, unsigned.clock.now()), { clerk: true });
    await unsigned.forge(decision.posted.id, { chosen: "standing" });
    await unsigned.ticket(TICKET);
    await fallsBack(unsigned, await unsigned.worker({ folder: unsigned.wt("o", "r", 2) }));

    const copied = await world();
    const other = await copied.approve("o/x");
    const signature = (await copied.store.get(other.id)).answer?.signature;
    expect(signature).toBeDefined();
    const mine = await copied.inbox.post(repoTrustQuestion("o/r", TRACK, copied.clock.now()), { clerk: true });
    await copied.forge(mine.decision.posted.id, { chosen: "standing", signature });
    await copied.ticket(TICKET);
    await fallsBack(copied, await copied.worker({ folder: copied.wt("o", "r", 2) }));
  });

  it("Other repo: an approval for o/r does not cover a worker of o/s", async () => {
    const w = await world();
    await w.approve("o/r");
    await w.tracks.add(parseTicketRef("o/s#1"), new Date(w.clock.now()));
    await w.ticket("o/s#5", { track: "o/s#1" });
    const r = await w.workerFor("klyro-worker-o-s-5-abcdef", "o/s#5", { track: "o/s#1" });
    await fallsBack(w, r);
  });

  describe("Folder outside the repo's worktrees", () => {
    async function outside(setup: (w: World) => Promise<SessionRecord>, says: string) {
      const w = await world();
      await w.approve();
      await w.ticket(TICKET);
      const r = await setup(w);
      const report = await fallsBack(w, r);
      expect(report.notes.some((n) => n.includes("does not cover") && n.includes(says))).toBe(true);
    }

    it("a temp folder outside the state directory", () => outside(async (w) => w.worker({ folder: await tempDir() }), "is not Klyro's worktree for o/r#2"));

    it("another ticket's worktree", () => outside((w) => w.worker({ folder: w.wt("o", "r", 3) }), "is not Klyro's worktree for o/r#2"));

    it("a repo folder that is a symlink out of the state directory", () =>
      outside(async (w) => {
        const elsewhere = await tempDir();
        await mkdir(join(w.stateDir, "worktrees", "o"), { recursive: true });
        await symlink(elsewhere, join(w.stateDir, "worktrees", "o", "r"));
        return w.worker({ folder: w.wt("o", "r", 2) });
      }, "is not"));

    it("a worktree folder that is itself a symlink", () =>
      outside(async (w) => {
        const elsewhere = await tempDir();
        await mkdir(join(w.stateDir, "worktrees", "o", "r"), { recursive: true });
        await symlink(elsewhere, w.wt("o", "r", 2));
        return w.worker({ folder: w.wt("o", "r", 2) });
      }, "is not"));
  });

  it("Project settings files: each of the three makes the worker fall back, named in the note and the evidence", async () => {
    for (const name of [".claude/settings.json", ".claude/settings.local.json", ".mcp.json"]) {
      const w = await world();
      await w.approve();
      await w.ticket(TICKET);
      const folder = w.wt("o", "r", 2);
      await mkdir(join(folder, ".claude"), { recursive: true });
      await writeFile(join(folder, name), "{}");
      const r = await w.worker({ folder });
      const report = await fallsBack(w, r);
      expect(report.notes.some((n) => n.includes("does not cover") && n.endsWith(`it holds ${name}; asking you`))).toBe(true);
      expect((await w.store.get(w.idOf(r))).posted.evidence.map((e) => e.fact).join("\n")).toContain(name);
    }
  });

  it("Ticket not working: no entry, in review, or closed", async () => {
    const none = await used();
    await none.w.ticket(TICKET, null);
    const noneReport = await fallsBack(none.w, none.r);
    expect(noneReport.notes.some((n) => n.includes("its ticket is not working"))).toBe(true);

    const review = await used();
    await review.w.ticket(TICKET, { status: "review" });
    const reviewReport = await fallsBack(review.w, review.r);
    expect(reviewReport.notes.some((n) => n.includes("its ticket is not working"))).toBe(true);

    const closed = await used();
    await closed.w.ticket(TICKET, { closed: true });
    await closed.w.run();
    expect(closed.w.tmux.keys).toEqual([]);
    expect(closed.w.appended).toEqual([]);
  });

  it("No live worker record: nothing is pressed; a manager gets a per-folder question", async () => {
    const removed = await used();
    await removed.w.registry.remove(W);
    await removed.w.run();
    expect(removed.w.tmux.keys).toEqual([]);
    expect(removed.w.appended).toEqual([]);

    const dead = await used();
    dead.w.tmux.sessions.delete(W);
    await dead.w.run();
    expect(dead.w.tmux.keys).toEqual([]);
    expect(dead.w.appended).toEqual([]);

    const w = await world();
    await w.approve();
    const m = await w.manager();
    await w.run();
    expect(w.tmux.keysOf(M)).toEqual([]);
    expect((await w.store.get(w.idOf(m))).posted.askFirst).toBe("trust-folder");
  });

  it("Existing question first: a per-folder question posted before the approval stays as it is", async () => {
    const w = await world();
    await w.ticket(TICKET);
    const r = await w.worker({ folder: w.wt("o", "r", 2) });
    await w.run();
    const before = await w.store.get(w.idOf(r));
    expect(before.status).toBe("open");
    await w.approve();
    await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect(await w.store.get(w.idOf(r))).toEqual(before);
    expect(w.appended).toEqual([]);
  });

  it("Dry run: lists the press and the expiry withdraw, and does neither", async () => {
    const { w, id } = await used();
    const file = join(w.stateDir, "clerk.json");
    const saved = await readFile(file, "utf8");
    const report = await w.run(true);
    expect(report.actions).toContain(`would press "Yes, I trust this folder" in ${W} (standing approval ${id} for o/r)`);
    expect(w.tmux.keys).toEqual([]);
    expect(w.appended).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(saved);

    const expired = await used();
    expired.w.clock.time = Date.parse(expired.expiresAt);
    const late = await expired.w.run(true);
    expect(late.actions).toContain(`would withdraw ${expired.id}: expired at ${expired.expiresAt}`);
    expect((await expired.w.store.get(expired.id)).status).not.toBe("withdrawn");
  });

  it("writes no Claude Code file: the trust code never names .claude.json", async () => {
    const root = join(import.meta.dirname, "..");
    for (const file of ["src/pipeline/trust.ts", "src/pipeline/repo-trust.ts"]) {
      expect(await readFile(join(root, file), "utf8")).not.toMatch(/\.claude\.json/);
    }
  });
});

describe("gates.folderTrust", () => {
  const PRESS = `press "Yes, I trust this folder" in ${W} (gates.folderTrust for o/r)`;
  const NOT_ANSWERED = `${W}: gates.folderTrust for o/r: the prompt may not be answered (`;

  /** A world that lists `folderTrust`, with ticket o/r#2 working. */
  async function listing(folderTrust: string[] | undefined = ["o/r"]) {
    const w = await world({ folderTrust });
    await w.ticket(TICKET);
    return w;
  }
  /** The same, with its worker at the prompt in its own worktree. */
  async function listed(folderTrust?: string[]) {
    const w = await listing(folderTrust);
    return { w, r: await w.worker({ folder: w.wt("o", "r", 2) }) };
  }
  const skipped = (w: World) => w.appended.filter((e) => e.type === "gate-skipped");
  const questions = async (w: World) => (await w.store.list()).filter((d) => d.posted.id.startsWith("trust-")).map((d) => d.posted.id);
  const entryOf = async (w: World, r: SessionRecord) => (await w.state.read()).trust[`standing-${w.idOf(r)}`];

  /** After one clerk run: no key, one per-folder question, and no record of a use. */
  async function asks(w: World, r: SessionRecord): Promise<ClerkReport> {
    const report = await w.run();
    expect(w.tmux.keysOf(r.name)).toEqual([]);
    expect(await questions(w)).toEqual([w.idOf(r)]);
    expect((await w.state.read()).outbox).toEqual([]);
    expect(w.appended).toEqual([]);
    return report;
  }

  it("presses once with its record saved before the first key, and the next run writes the event once", async () => {
    const { w, r } = await listed();
    const atKey: Awaited<ReturnType<ClerkStateStore["read"]>>[] = [];
    w.tmux.beforeKey = async () => void atKey.push(await w.state.read());
    const report = await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect(await questions(w)).toEqual([]);
    expect(report.actions).toContain(PRESS);
    const detail = `${W}: the clerk went to answer the folder-trust prompt for \`${r.cwd}\` for ${TICKET} without asking: \`gates.folderTrust\` lists o/r. If the prompt is still open, the next clerk run asks the owner.`;
    const event = { type: "gate-skipped", ticket: TICKET, session: W, detail };
    expect(atKey[0]?.outbox).toEqual([{ track: TRACK, event }]);
    expect(atKey[0]?.trust[`standing-${w.idOf(r)}`]).toEqual({ at: w.clock.now(), session: W, startedAt: r.startedAt, sent: w.clock.now(), standing: "gates.folderTrust" });
    expect(w.appended).toEqual([]);
    w.tmux.screens.set(W, "> working on it\n");
    await w.run();
    expect(w.appended).toEqual([{ track: TRACK, ...event }]);
    expect((await w.state.read()).outbox).toEqual([]);
    await w.run();
    expect(w.appended).toHaveLength(1);
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
  });

  it("sends no key when the record cannot be saved, puts the entry back, and asks in the same run", async () => {
    const { w, r } = await listed();
    const before = { at: w.clock.now() - MIN, session: W, startedAt: r.startedAt, standing: "repo-trust-old", standingFailed: w.clock.now() - MIN };
    const state = await w.state.read();
    state.trust[`standing-${w.idOf(r)}`] = before;
    await w.state.write(state, w.clock.now());
    const write = w.state.write.bind(w.state);
    let failed = 0;
    w.state.write = async (...args) => {
      if (failed++ === 0) throw new Error("disk full");
      return write(...args);
    };
    const report = await asks(w, r);
    expect(report.notes).toContain(`${W}: gates.folderTrust for o/r was not used, since its record could not be saved (disk full); asking you`);
    expect(await entryOf(w, r)).toEqual(before);

    const none = await listed();
    const writeNone = none.w.state.write.bind(none.w.state);
    let first = true;
    none.w.state.write = async (...args) => {
      if (first) {
        first = false;
        throw new Error("disk full");
      }
      return writeNone(...args);
    };
    await asks(none.w, none.r);
    expect(await entryOf(none.w, none.r)).toBeUndefined();
  });

  it("keeps the record when every save after the key fails: the next clerk writes it and asks", async () => {
    const { w, r } = await listed();
    const write = w.state.write.bind(w.state);
    w.tmux.stuck = true;
    w.tmux.beforeKey = async () => {
      w.state.write = async () => {
        throw new Error("disk full");
      };
    };
    await expect(w.run()).rejects.toThrow("disk full");
    expect(w.tmux.keysOf(W)).toEqual(["Down"]);
    w.tmux.beforeKey = undefined;
    w.state.write = write;
    await w.run();
    expect(skipped(w)).toHaveLength(1);
    expect(w.tmux.keysOf(W)).toEqual(["Down"]);
    expect(await questions(w)).toEqual([w.idOf(r)]);
  });

  it("keeps an event that cannot be appended until a run writes it", async () => {
    const { w } = await listed();
    await w.run();
    w.tmux.screens.set(W, "> working on it\n");
    w.fail.append = new Error("locked");
    await w.run();
    expect((await w.state.read()).outbox).toHaveLength(1);
    delete w.fail.append;
    await w.run();
    expect(skipped(w)).toHaveLength(1);
    expect((await w.state.read()).outbox).toEqual([]);
  });

  it("applies in the run that withdraws a signed approval past its end, and a dry run reports both", async () => {
    const w = await listing();
    const { id, expiresAt } = await w.approve();
    w.clock.time = Date.parse(expiresAt);
    await w.ticket(TICKET);
    await w.worker({ folder: w.wt("o", "r", 2) });
    const dry = await w.run(true);
    expect(dry.actions).toEqual(expect.arrayContaining([`would withdraw ${id}: expired at ${expiresAt}`, `would ${PRESS}`]));
    expect(w.tmux.keys).toEqual([]);
    const report = await w.run();
    expect(report.actions).toEqual(expect.arrayContaining([`withdraw ${id}: expired at ${expiresAt}`, PRESS]));
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect(await questions(w)).toEqual([]);
  });

  it("asks when a question after a revoke ran out unanswered, or with a signature that does not check", async () => {
    for (const signed of [false, true]) {
      const w = await listing();
      const { id } = await w.approve();
      await w.store.withdraw(id, "revoked by the owner (klyro repo-trust revoke)");
      const next = await w.inbox.post(repoTrustQuestion("o/r", TRACK, w.clock.now()), { clerk: true, fresh: true });
      const nextId = next.decision.posted.id;
      const signature = (await w.store.get(id)).answer?.signature;
      if (signed) await w.forge(nextId, { chosen: "standing", signature });
      const end = next.decision.posted.repoTrust?.expiresAt ?? "";
      w.clock.time = Date.parse(end);
      await w.ticket(TICKET);
      const report = await asks(w, await w.worker({ folder: w.wt("o", "r", 2) }));
      expect(report.actions).toContain(`withdraw ${nextId}: expired at ${end}`);
      expect(report.notes).toContain(`${W}: gates.folderTrust lists o/r, but its standing approval ${nextId} is revoked (expired at ${end}); asking you`);
    }
  });

  it("uses an active approval first, and not the list when a folder check fails under it", async () => {
    const w = await listing();
    const { id } = await w.approve();
    const r = await w.worker({ folder: w.wt("o", "r", 2) });
    const report = await w.run();
    expect(report.actions).toContain(`press "Yes, I trust this folder" in ${W} (standing approval ${id} for o/r)`);
    expect(w.appended.map((e) => e.type)).toEqual(["repo-trust-used"]);
    expect((await w.state.read()).outbox).toEqual([]);
    expect((await entryOf(w, r))?.standing).toBe(id);

    const failing = await listing();
    const approval = await failing.approve();
    const folder = failing.wt("o", "r", 2);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, ".mcp.json"), "{}");
    const failed = await asks(failing, await failing.worker({ folder }));
    expect(failed.notes).toContain(`${W}: the standing approval ${approval.id} for o/r does not cover ${folder}: it holds .mcp.json; asking you`);
  });

  it.each<[string, string, (w: World, id: string) => Promise<unknown>]>([
    ["open", "open", async () => {}],
    ["not signed", "not-signed", (w, id) => w.forge(id, { chosen: "standing" })],
    ["answered ask-each-time", "ask-each-time", (w, id) => w.sign(id, "ask-each-time")],
    [
      "revoked by the owner",
      "revoked (revoked by the owner \\u001b)",
      async (w, id) => {
        await w.sign(id, "standing");
        await w.store.withdraw(id, "revoked by the owner \u001b");
      },
    ],
  ])("asks while the standing approval is %s, with a note that names the list and the state", async (_what, state, arrange) => {
    const w = await listing();
    const { decision } = await w.inbox.post(repoTrustQuestion("o/r", TRACK, w.clock.now()), { clerk: true });
    await arrange(w, decision.posted.id);
    const report = await asks(w, await w.worker({ folder: w.wt("o", "r", 2) }));
    expect(report.notes).toContain(`${W}: gates.folderTrust lists o/r, but its standing approval ${decision.posted.id} is ${state}; asking you`);
  });

  it("asks when the standing approval names another repository", async () => {
    const w = await listing();
    const id = repoTrustDecisionId("o/r");
    await w.inbox.post({ ...repoTrustQuestion("o/s", TRACK, w.clock.now()), id }, { clerk: true });
    await w.sign(id, "standing");
    const report = await asks(w, await w.worker({ folder: w.wt("o", "r", 2) }));
    expect(report.notes).toContain(`${W}: gates.folderTrust lists o/r, but its standing approval ${id} is other-repo; asking you`);
  });

  it("holds only for a repository on the list, whatever the case of the ticket", async () => {
    for (const folderTrust of [["o/other"], []]) {
      const { w, r } = await listed(folderTrust);
      const report = await asks(w, r);
      expect(report.notes.filter((n) => n.includes("gates.folderTrust"))).toEqual([]);
    }
    const missing = await world();
    await missing.ticket(TICKET);
    await asks(missing, await missing.worker({ folder: missing.wt("o", "r", 2) }));

    const w = await listing();
    await w.worker({ folder: w.wt("o", "r", 2), record: { ref: "O/R#2" } });
    expect((await w.run()).actions).toContain(PRESS);
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
  });

  describe("asks, with a note that names the list, for", () => {
    const refused: ReadonlyArray<readonly [string, string, (w: World) => Promise<SessionRecord>]> = [
      ...[".mcp.json", ".claude/settings.json", ".claude/settings.local.json"].map(
        (name) =>
          [
            `a folder that holds ${name}`,
            `it holds ${name}`,
            async (w: World) => {
              const folder = w.wt("o", "r", 2);
              await mkdir(join(folder, ".claude"), { recursive: true });
              await writeFile(join(folder, name), "{}");
              return w.worker({ folder });
            },
          ] as const,
      ),
      [
        "a ticket that is not working",
        "its ticket is not working",
        async (w) => {
          await w.ticket(TICKET, { status: "review" });
          return w.worker({ folder: w.wt("o", "r", 2) });
        },
      ],
      ["a folder that is not Klyro's worktree", "it is not Klyro's worktree for o/r#2", async (w) => w.worker({ folder: await tempDir() })],
      [
        "a worktree folder that is a symlink",
        "its real path",
        async (w) => {
          await mkdir(join(w.stateDir, "worktrees", "o", "r"), { recursive: true });
          await symlink(await tempDir(), w.wt("o", "r", 2));
          return w.worker({ folder: w.wt("o", "r", 2) });
        },
      ],
      [
        "a repository folder that is a symlink",
        "its real path",
        async (w) => {
          await mkdir(join(w.stateDir, "worktrees", "o"), { recursive: true });
          await symlink(await tempDir(), join(w.stateDir, "worktrees", "o", "r"));
          return w.worker({ folder: w.wt("o", "r", 2) });
        },
      ],
    ];
    it.each(refused)("%s", async (_what, says, arrange) => {
      const w = await listing();
      const r = await arrange(w);
      const report = await asks(w, r);
      expect(report.notes.some((n) => n.startsWith(`${W}: gates.folderTrust for o/r does not cover ${r.cwd}: ${says}`))).toBe(true);
      expect(await entryOf(w, r)).toBeUndefined();
    });
  });

  it("asks in the same run when project settings appear between the folder check and the press", async () => {
    const { w, r } = await listed();
    const write = w.state.write.bind(w.state);
    w.state.write = async (...args) => {
      await write(...args);
      await writeFile(join(r.cwd, ".mcp.json"), "{}");
    };
    const report = await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect(await questions(w)).toEqual([w.idOf(r)]);
    expect(report.notes).toContain(`${W}: gates.folderTrust for o/r does not cover ${r.cwd}: it holds .mcp.json; asking you`);
    // The record stays: one too many is better than none.
    expect((await w.state.read()).outbox).toHaveLength(1);
    expect((await entryOf(w, r))?.standing).toBe("gates.folderTrust");
  });

  it("asks for a manager at the prompt", async () => {
    const w = await listing();
    await asks(w, await w.manager());
  });

  it("has one try: after an error, before any key or with the cursor moved, the next run asks", async () => {
    for (const moved of [false, true]) {
      const { w, r } = await listed();
      const lock = join(w.stateDir, `trust-${W}.lock`);
      if (moved) w.tmux.stuck = true;
      else await writeFile(lock, `${process.pid}\n`);
      const report = await w.run();
      const keys = moved ? ["Down"] : [];
      expect(w.tmux.keysOf(W)).toEqual(keys);
      expect(report.notes.some((n) => n.startsWith(NOT_ANSWERED) && n.endsWith("); the next clerk run asks you if it is still open"))).toBe(true);
      expect(report.actions).not.toContain(PRESS);
      expect(await questions(w)).toEqual([]);
      if (moved) w.tmux.screens.set(W, w.prompt(r.cwd));
      else await rm(lock);
      await w.run();
      await w.run();
      expect(w.tmux.keysOf(W)).toEqual(keys);
      expect(skipped(w)).toHaveLength(1);
      expect(await questions(w)).toEqual([w.idOf(r)]);
    }
  });

  it("gives a press that failed under an approval which then expired one try, then asks", async () => {
    const w = await listing();
    const { id, expiresAt } = await w.approve();
    w.clock.time = Date.parse(expiresAt) - MIN;
    await w.ticket(TICKET);
    const r = await w.worker({ folder: w.wt("o", "r", 2) });
    const lock = join(w.stateDir, `trust-${W}.lock`);
    await writeFile(lock, `${process.pid}\n`);
    await w.run();
    expect(await entryOf(w, r)).toMatchObject({ standing: id, standingFailed: w.clock.now() });
    w.clock.time = Date.parse(expiresAt);
    const second = await w.run();
    expect(second.notes.some((n) => n.startsWith(NOT_ANSWERED))).toBe(true);
    expect(await questions(w)).toEqual([]);
    await rm(lock);
    await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect(skipped(w)).toHaveLength(1);
    expect(await questions(w)).toEqual([w.idOf(r)]);
  });

  it("only reports the press on a dry run", async () => {
    const { w } = await listed();
    const file = join(w.stateDir, "clerk.json");
    const saved = await readFile(file, "utf8");
    const report = await w.run(true);
    expect(report.actions).toContain(`would ${PRESS}`);
    expect(w.tmux.keys).toEqual([]);
    expect(w.appended).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(saved);
  });

  it("is named in SPEC and the manager playbook", async () => {
    const root = join(import.meta.dirname, "..");
    const lines = unwrap(await readFile(join(root, "SPEC.md"), "utf8")).split("\n");
    expect(lines.filter((l) => l.includes("gates.folderTrust")).length).toBeGreaterThanOrEqual(6);
    expect(lines.find((l) => l.startsWith("- **Standing folder trust.**"))).toContain("`gates.folderTrust`");
    const skill = await readFile(join(root, "plugin", "skills", "manager", "SKILL.md"), "utf8");
    expect(skill.split("gates.folderTrust")).toHaveLength(3);
    expect(skill.split("\n").find((l) => l.startsWith("| `gate-skipped`"))).toContain("`gates.folderTrust`");
  });
});

describe("a worker whose role the owner moved to another runtime", () => {
  const ON_CODEX = parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx" } } });
  /** A worker of `kind` at its own prompt while the worker role is on the other kind, with the clerk and the sessions on the real `sessionScreen`. */
  async function moved(kind: "claude-code" | "codex", options: WorldOptions = {}) {
    const w = await world({ ...options, config: kind === "codex" ? parseConfig({}) : ON_CODEX });
    await w.ticket(TICKET);
    const clone = join(w.stateDir, "repos", "o", "r");
    await mkdir(clone, { recursive: true });
    const r = await w.workerFor(W, TICKET, kind === "codex" ? { kind } : {});
    if (kind === "codex") w.tmux.screens.set(W, plainScreen(trustScreen({ folder: r.cwd, clone: await realpath(clone) })));
    return { w, r, id: w.idOf(r) };
  }
  const MOVED = [["codex", ["Enter"], "Codex CLI"], ["claude-code", ["Down", "Enter"], "Claude Code"]] as const;

  it.each(MOVED)("on %s gets its own keys, for a signed answer and under the owner's list", async (kind, keys, name) => {
    const { w, id } = await moved(kind);
    await w.run();
    expect((await w.store.get(id)).posted.why).toContain(`${name} stopped`);
    await w.sign(id, "trust");
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(keys);

    const listed = await moved(kind, { folderTrust: ["o/r"] });
    await listed.w.run();
    expect(listed.w.tmux.keysOf(W)).toEqual(keys);
  });

  it.each(["codex", "claude-code"] as const)("on %s is kept from its prompt by its own project settings, under the list and on a signed answer", async (kind) => {
    const settings = async (r: SessionRecord) => {
      const [folder, file] = kind === "codex" ? [".codex", "hooks.json"] : [".claude", "settings.json"];
      await mkdir(join(r.cwd, folder), { recursive: true });
      await writeFile(join(r.cwd, folder, file), "{}");
    };
    const listed = await moved(kind, { folderTrust: ["o/r"] });
    await settings(listed.r);
    await listed.w.run();
    expect(listed.w.tmux.keys).toEqual([]);
    if (kind === "claude-code") return;
    const { w, r, id } = await moved(kind);
    await w.run();
    await w.sign(id, "trust");
    await settings(r);
    await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect((await w.store.get(id)).withdrawn?.reason).toBe("Codex CLI would load .codex/hooks.json in its worktree");
  });

  it.each(["codex", "claude-code"] as const)("on %s has a signed answer withdrawn, not used up, when the run's list has no record of it", async (kind) => {
    const { w, id } = await moved(kind);
    await w.run();
    await w.sign(id, "trust");
    // The list misses it; its record and its prompt are there, so only the clerk's own check can stop the key.
    vi.spyOn(w.svc, "list").mockResolvedValue([]);
    await w.run();
    const after = await w.store.get(id);
    expect(after.acted).toBeUndefined();
    expect(after.withdrawn?.reason).toBe("the session ended or was restarted");
    expect(w.tmux.keys).toEqual([]);
  });

  it.each(["codex", "claude-code"] as const)("on %s is covered by a standing approval for its own kind, not for its role's", async (kind) => {
    const { w } = await moved(kind);
    // An approval from before Codex: it covers workers on Claude Code only.
    const { repoTrust, ...question } = repoTrustQuestion("o/r", TRACK, w.clock.now());
    const { decision } = await w.inbox.post({ ...question, repoTrust: { repo: repoTrust.repo, expiresAt: repoTrust.expiresAt } }, { clerk: true });
    const approval = decision.posted.id;
    await w.sign(approval, "standing");
    const report = await w.run();
    expect(w.tmux.keysOf(W)).toEqual(kind === "codex" ? [] : ["Down", "Enter"]);
    const refusal = `${W}: the standing approval ${approval} for o/r does not cover workers on Codex CLI; asking you`;
    expect(report.notes.includes(refusal)).toBe(kind === "codex");
  });

  it("gets no key on the retry of an answer already acted on once a run has no record of it, and is not retried later", async () => {
    const { w, id } = await moved("codex");
    await w.run();
    await w.sign(id, "trust");
    const lock = join(w.stateDir, `trust-${W}.lock`);
    await writeFile(lock, `${process.pid}\n`);
    await w.run();
    expect((await w.store.get(id)).acted?.chosen).toBe("trust");
    await rm(lock);
    const list = vi.spyOn(w.svc, "list").mockResolvedValue([]);
    await w.run();
    // The rule that stops the retry: the run marks that the session left the prompt. `press` checks for the record too, which no run reaches.
    expect((await w.state.read()).trust[id]?.left).toBe(w.clock.now());
    list.mockRestore();
    await w.run();
    expect(w.tmux.keys).toEqual([]);
  });
});

describe("a worker on Codex CLI", () => {
  const clonePath = (w: World) => join(w.stateDir, "repos", "o", "r");
  const codexPrompt = async (w: World, folder: string) => plainScreen(trustScreen({ folder, clone: await realpath(clonePath(w)) }));

  interface CodexOptions extends WorldOptions {
    /** Put managers on Codex CLI too; unset, they run on Claude Code. */
    readonly managers?: boolean;
    /** The kind the clerk takes the worker's runtime for; unset, `codex`. */
    readonly kind?: RuntimeKind;
    /** Runs before the clerk's `n`th look for project settings files, from 1. */
    readonly beforeLook?: (n: number) => void;
  }
  /** A world whose workers run on Codex CLI. */
  function codexWorld({ managers = false, kind = "codex", beforeLook, ...options }: CodexOptions) {
    const { codex } = SESSION_SCREENS;
    const { trust } = codex.reader;
    let looks = 0;
    // The clerk reads `projectConfig` once at the start of each look.
    const watched = {
      ...trust,
      get projectConfig() {
        beforeLook?.(++looks);
        return trust.projectConfig;
      },
    };
    const ofWorker: RuntimeScreen = { ...codex, kind, reader: { ...codex.reader, trust: watched } };
    const pick = (worker: RuntimeScreen) => ({ role }: SessionRecord) => (role === "worker" ? worker : managers ? codex : SESSION_SCREENS["claude-code"]);
    const config = parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx" } } });
    return world({ ...options, config, screens: { service: pick(codex), clerk: pick(ofWorker) } });
  }

  /** A worker at Codex's prompt in its own worktree, with its ticket working. */
  async function codexWorker(options: CodexOptions = {}) {
    const w = await codexWorld(options);
    await w.ticket(TICKET);
    await mkdir(clonePath(w), { recursive: true });
    const r = await w.workerFor(W, TICKET, { kind: "codex" });
    w.tmux.screens.set(W, await codexPrompt(w, r.cwd));
    return { w, r, id: w.idOf(r) };
  }
  async function codexConfig(folder: string, name = "hooks.json") {
    await mkdir(join(folder, ".codex"), { recursive: true });
    await writeFile(join(folder, ".codex", name), "{}");
  }
  const trustQuestions = async (w: World) => (await w.store.list()).map((d) => d.posted.id).filter((id) => id.startsWith("trust-")).sort();
  const aboutPrompt = (report: ClerkReport) => report.notes.filter((n) => n.startsWith(`${W}: Klyro asks no question about its folder-trust prompt`));

  it("gets one question with Codex's own texts, and none of Claude Code's", async () => {
    const { w, r, id } = await codexWorker();
    const report = await w.run();
    await w.run();
    expect(await trustQuestions(w)).toEqual([id]);
    expect(aboutPrompt(report)).toEqual([]);
    const { posted } = await w.store.get(id);
    expect(posted.why).toBe(`Codex CLI stopped \`${W}\` at its folder-trust prompt; it does nothing until the folder is trusted, and only you decide that.`);
    expect(posted.evidence).toEqual([
      { fact: `The screen shows Codex CLI's folder-trust prompt for \`${r.cwd}\`.`, source: `klyro session peek ${W}` },
      { fact: `\`${r.cwd}\` is Klyro's worktree for o/r#2 on branch klyro/2, from the clone repos/o/r.`, source: "Klyro's session record (sessions.json)" },
      {
        fact: `Neither \`${r.cwd}\` nor the clone repos/o/r has .codex/config.toml, .codex/hooks.json, .codex/rules or .codex/agents.`,
        source: `files in ${r.cwd} and in the clone repos/o/r`,
      },
      { fact: "Codex CLI keeps the trust in this session's own settings, for the path of the clone repos/o/r, until the session starts again.", source: "docs/runtimes/codex.md" },
    ]);
    expect(posted.options[0]?.effect).toBe(
      `Klyro's clerk checks the prompt again and presses "Trust and continue" in ${W}; Codex CLI may then load this folder's project settings and hooks.`,
    );
    for (const text of ["Claude Code", ".claude", ".mcp.json", "Yes, I trust this folder"]) expect(JSON.stringify(posted)).not.toContain(text);
    expect(w.tmux.keys).toEqual([]);
  });

  it("gets one Enter for a signed trust, and nothing for an unsigned one", async () => {
    const { w, r, id } = await codexWorker();
    await w.run();
    await w.sign(id, "trust");
    const report = await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
    expect(report.actions).toContain(`press "Trust and continue" in ${W} (${id})`);
    expect((await w.state.read()).trust[id]?.sent).toBe(w.clock.now());
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
    expect(r.cwd).toBe((await w.store.get(id)).posted.trust?.folder);

    const unsigned = await codexWorker();
    await unsigned.w.run();
    await unsigned.w.forge(unsigned.id, { chosen: "trust" });
    await unsigned.w.run();
    expect(unsigned.w.tmux.keys).toEqual([]);
    expect((await unsigned.w.store.get(unsigned.id)).acted).toBeUndefined();
  });

  it("is stopped and its ticket held for dont-trust", async () => {
    const { w, id } = await codexWorker();
    await w.run();
    await w.sign(id, "dont-trust");
    await w.run();
    expect(w.stops).toEqual([{ name: W, keepWorktree: true }]);
    expect(w.holds).toEqual([{ ref: TICKET, status: "held", from: ["working"] }]);
    expect(w.tmux.keys).toEqual([]);
  });

  it("leaves a manager on Claude Code its own question", async () => {
    const { w } = await codexWorker();
    const m = await w.manager();
    await w.run();
    const { posted } = await w.store.get(w.idOf(m));
    expect(posted.why).toContain("Claude Code stopped");
    expect(JSON.stringify(posted)).not.toContain("Codex");
  });

  it("names the cursor's own option when it moved, in the one note of an open question", async () => {
    const { w, r, id } = await codexWorker();
    await w.run();
    w.tmux.screens.set(W, (await codexPrompt(w, r.cwd)).replace("› 1.", "  1.").replace("  2.", "› 2."));
    const report = await w.run();
    expect(report.notes).toContain(`${id}: the cursor is not on "Trust and continue"`);
    expect(aboutPrompt(report)).toEqual([]);
    await w.sign(id, "trust");
    await w.run();
    expect((await w.store.get(id)).withdrawn?.reason).toBe('the cursor is not on "Trust and continue"');
    expect(w.tmux.keys).toEqual([]);
  });

  const places: Array<[string, (w: World, r: SessionRecord) => string]> = [
    ["its worktree", (_w, r) => r.cwd],
    ["its clone", (w) => clonePath(w)],
  ];

  it.each(places)("gets no key, and its question withdrawn, when hooks appear in %s before the signed answer is used", async (where, folderOf) => {
    const { w, r, id } = await codexWorker();
    await w.run();
    await codexConfig(folderOf(w, r));
    await w.sign(id, "trust");
    await w.run();
    const after = await w.store.get(id);
    expect(w.tmux.keys).toEqual([]);
    expect(after.acted).toBeUndefined();
    expect(after.withdrawn?.reason).toBe(`Codex CLI would load .codex/hooks.json in ${where}`);
  });

  it.each(places)("gets no question, and one note each run, when hooks are in %s already", async (where, folderOf) => {
    const { w, r } = await codexWorker();
    await codexConfig(folderOf(w, r));
    for (let i = 0; i < 2; i++) {
      const report = await w.run();
      expect(aboutPrompt(report)).toEqual([
        `${W}: Klyro asks no question about its folder-trust prompt, since Codex CLI would load .codex/hooks.json in ${where}; answer the prompt in the session's window`,
      ]);
      expect(await trustQuestions(w)).toEqual([]);
      w.clock.advance(11 * MIN);
    }
    expect(w.tmux.keys).toEqual([]);
  });

  it.each(["config.toml", "hooks.json", "rules", "agents"])("gets no question for .codex/%s, a dangling link included", async (name) => {
    const { w, r } = await codexWorker();
    await mkdir(join(r.cwd, ".codex"));
    await symlink(join(r.cwd, "nowhere"), join(r.cwd, ".codex", name));
    const [note] = aboutPrompt(await w.run());
    expect(note).toContain(`.codex/${name} in its worktree`);
    expect(await trustQuestions(w)).toEqual([]);
  });

  it("counts settings that cannot be ruled out as there", async () => {
    const { w, r } = await codexWorker();
    // A file in the folder's place: lstat below it fails with ENOTDIR.
    await writeFile(join(r.cwd, ".codex"), "");
    const [note] = aboutPrompt(await w.run());
    expect(note).toContain(".codex/config.toml in its worktree, .codex/hooks.json in its worktree");
    expect(await trustQuestions(w)).toEqual([]);
  });

  it.each(places)("gets no key and one note when hooks appear in %s between the mark and the key, on the retry too", async (where, folderOf) => {
    const { w, r, id } = await codexWorker();
    await w.run();
    await w.sign(id, "trust");
    const acted = w.store.acted.bind(w.store);
    w.store.acted = async (...args) => {
      const decision = await acted(...args);
      await codexConfig(folderOf(w, r));
      return decision;
    };
    for (let i = 0; i < 2; i++) {
      const report = await w.run();
      expect(report.notes.filter((n) => n.includes(W) || n.startsWith(id))).toEqual([
        `${id}: no key was sent, since Codex CLI would load .codex/hooks.json in ${where}; answer the prompt in the session's window`,
      ]);
      expect((await w.store.get(id)).acted?.chosen).toBe("trust");
      expect((await w.state.read()).trust[id]?.sent).toBeUndefined();
      w.clock.advance(MIN);
    }
    expect(w.tmux.keys).toEqual([]);
  });

  it("gets no second key after a press that threw, and a new question while the prompt still shows", async () => {
    const { w, id } = await codexWorker();
    await w.run();
    await w.sign(id, "trust");
    w.tmux.failKey = new Error("tmux timed out");
    const report = await w.run();
    expect(report.notes.some((n) => n.startsWith(`${id}: `) && n.includes(KEY_MAY_BE_SENT))).toBe(true);
    w.tmux.failKey = undefined;
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
    expect(await trustQuestions(w)).toEqual([id, `${id}-2`]);
    expect((await w.store.get(`${id}-2`)).status).toBe("open");
  });

  it("restored, is asked again: the earlier answer presses nothing, its own one Enter, and a turn since stops both", async () => {
    const { w, r, id } = await codexWorker();
    await w.run();
    await w.sign(id, "trust");
    // A turn and a transcript of the earlier run.
    const before = w.clock.now();
    await writeActivity(w, W, "stop", before);
    const folder = join(w.stateDir, "codex-home", "sessions", "2026", "12", "10");
    const transcript = join(folder, "rollout-2026-12-10T12-00-00-01990000-0000-7000-8000-00000000000a.jsonl");
    await mkdir(folder, { recursive: true });
    await writeFile(transcript, `${JSON.stringify({ timestamp: "2026-12-10T12:00:00.000Z", type: "session_meta", payload: { session_id: "01990000-0000-7000-8000-00000000000a", id: "01990000-0000-7000-8000-00000000000a", cwd: r.cwd } })}\n`);
    await utimes(transcript, before / 1000, before / 1000);
    w.clock.advance(30 * MIN);
    const restored = { ...r, startedAt: new Date(w.clock.now()).toISOString() };
    await w.registry.put(restored);
    w.clock.advance(MIN);
    await w.run();
    const fresh = w.idOf(restored);
    expect(w.tmux.keys).toEqual([]);
    expect((await w.store.get(id)).withdrawn?.reason).toBe("the session ended or was restarted");
    expect(await trustQuestions(w)).toEqual([id, fresh].sort());
    await w.sign(fresh, "trust");
    const turned = w.clock.now() / 1000;
    await utimes(transcript, turned, turned);
    const report = await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect((await w.store.get(fresh)).withdrawn?.reason).toBe("the session has had a turn or shows another menu");
    expect(report.actions.filter((a) => a.startsWith("press"))).toEqual([]);
    // Without that turn, the restored session is asked again and its own answer presses once.
    await utimes(transcript, before / 1000, before / 1000);
    await w.run();
    await w.sign(`${fresh}-2`, "trust");
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
  });

  const PRESS = `press "Trust and continue" in ${W}`;
  /** What the clerk did about the repository's approval or list: its events, those not written yet included. */
  const uses = async (w: World) => [...w.appended, ...(await w.state.read()).outbox.map((o) => o.event)];
  /** A signed approval whose file has no `runtimes`, as Klyro wrote it before the field. */
  async function approveOld(w: World) {
    const { repoTrust, ...question } = repoTrustQuestion("o/r", TRACK, w.clock.now());
    const { decision } = await w.inbox.post({ ...question, repoTrust: { repo: repoTrust.repo, expiresAt: repoTrust.expiresAt } }, { clerk: true });
    await w.sign(decision.posted.id, "standing");
    return decision.posted.id;
  }

  describe.each(["approval", "gate"] as const)("under the %s of its repository", (kind) => {
    /** A worker at Codex's prompt whose repository has a new approval, or is on the list. */
    async function covered(options: CodexOptions = {}) {
      const made = await codexWorker({ ...options, ...(kind === "gate" ? { folderTrust: ["o/r"] } : {}) });
      const approval = kind === "approval" ? (await made.w.approve()).id : "";
      const how = kind === "approval" ? `standing approval ${approval} for o/r` : "gates.folderTrust for o/r";
      return { ...made, approval, how, source: kind === "approval" ? `the ${how}` : how };
    }
    const about = (report: ClerkReport) => report.notes.filter((n) => n.includes(W));

    it("gets one Enter, no question and one event that names Codex CLI", async () => {
      const { w, r, id, how, approval } = await covered();
      const atKey: Awaited<ReturnType<ClerkStateStore["read"]>>[] = [];
      w.tmux.beforeKey = async () => void atKey.push(await w.state.read());
      expect((await w.run(true)).actions).toContain(`would ${PRESS} (${how})`);
      expect(w.tmux.keys).toEqual([]);
      const report = await w.run();
      expect(report.actions).toContain(`${PRESS} (${how})`);
      expect(about(report)).toEqual([]);
      w.tmux.screens.set(W, "working\n");
      await w.run();
      expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
      expect(await trustQuestions(w)).toEqual([]);
      expect(w.appended).toHaveLength(1);
      const [event] = w.appended;
      expect(event).toMatchObject({ track: TRACK, type: kind === "approval" ? "repo-trust-used" : "gate-skipped", ticket: TICKET, session: W });
      expect(event?.detail).toContain(
        kind === "approval"
          ? `the clerk trusted \`${r.cwd}\` on Codex CLI for ${TICKET} under the owner's standing approval ${approval}`
          : `the clerk went to answer the folder-trust prompt on Codex CLI for \`${r.cwd}\` for ${TICKET} without asking`,
      );
      if (kind === "gate") {
        expect(atKey[0]?.outbox).toHaveLength(1);
        expect(atKey[0]?.trust[`standing-${id}`]).toMatchObject({ sent: w.clock.now(), standing: "gates.folderTrust" });
      }
    });

    it("gets one Enter with the state folder itself behind a link", async () => {
      const stateDir = join(await tempDir(), "state");
      await symlink(await tempDir(), stateDir);
      const { w } = await covered({ stateDir });
      await w.run();
      expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
      expect(await trustQuestions(w)).toEqual([]);
    });

    const failing: Array<[string, string, (w: World, r: SessionRecord) => Promise<Partial<SessionRecord>>]> = [
      [
        "a clone of another repository",
        "its clone ",
        async (w, r) => {
          const other = join(w.stateDir, "repos", "o", "other");
          await mkdir(other, { recursive: true });
          return { worktree: { path: r.cwd, branch: "klyro/2", repoDir: other } };
        },
      ],
      [
        "a clone that is a link to elsewhere",
        "its clone's real path",
        async (w) => {
          await rm(clonePath(w), { recursive: true });
          await symlink(await tempDir(), clonePath(w));
          return {};
        },
      ],
      [
        "a clone below a link",
        "its clone's real path",
        async (w) => {
          const elsewhere = await tempDir();
          await mkdir(join(elsewhere, "r"));
          await rm(join(w.stateDir, "repos", "o"), { recursive: true });
          await symlink(elsewhere, join(w.stateDir, "repos", "o"));
          return {};
        },
      ],
      ["a ticket in review", "its ticket is not working", async (w) => (await w.ticket(TICKET, { status: "review" }), {})],
      ["a folder that is not the ticket's", "it is not Klyro's worktree", async () => ({ cwd: await tempDir() })],
      ["a worktree path that is not the ticket's", "it is not Klyro's worktree", async (w) => ({ worktree: { path: w.wt("o", "r", 3), branch: "klyro/2", repoDir: clonePath(w) } })],
      [
        "a worktree that leaves the state folder",
        "its real path",
        async (_w, r) => {
          await rm(r.cwd, { recursive: true });
          await symlink(await tempDir(), r.cwd);
          return {};
        },
      ],
    ];
    it.each(failing)("gets no key, a note and a question for %s", async (_what, says, arrange) => {
      const { w, r, source } = await covered();
      const changed = { ...r, ...(await arrange(w, r)) };
      await w.registry.put(changed);
      w.tmux.screens.set(W, plainScreen(trustScreen({ folder: changed.cwd, clone: await realpath(changed.worktree?.repoDir ?? "") })));
      const report = await w.run();
      expect(w.tmux.keys).toEqual([]);
      expect(await trustQuestions(w)).toEqual([w.idOf(changed)]);
      expect(await uses(w)).toEqual([]);
      const notes = about(report);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(`${W}: ${source} does not cover ${changed.cwd}: ${says}`);
      expect(notes[0]).toMatch(/; asking you$/);
    });

    it("gets no key, no event, no note and no question once its ticket is closed, as on Claude Code", async () => {
      const { w } = await covered();
      await w.ticket(TICKET, { closed: true });
      expect(about(await w.run())).toEqual([]);
      expect(w.tmux.keys).toEqual([]);
      expect(await uses(w)).toEqual([]);
      expect(await trustQuestions(w)).toEqual([]);
    });

    /** No key, no question, and exactly one note that names `files` and sends the owner to the window. */
    async function toTheWindow({ w, r, source }: Awaited<ReturnType<typeof covered>>, files: string) {
      const report = await w.run();
      expect(w.tmux.keys).toEqual([]);
      expect(await trustQuestions(w)).toEqual([]);
      expect(about(report)).toEqual([
        `${W}: ${source} does not cover ${r.cwd}; Klyro asks no question about its folder-trust prompt, since Codex CLI would load ${files}; answer the prompt in the session's window`,
      ]);
    }

    it.each(places)("gets no key, no question and one note for hooks in %s", async (where, folderOf) => {
      const made = await covered();
      await codexConfig(folderOf(made.w, made.r));
      await toTheWindow(made, `.codex/hooks.json in ${where}`);
      expect(await uses(made.w)).toEqual([]);
    });

    it.each(places)("gets the same when hooks appear in %s between the check and the key", async (where, folderOf) => {
      let folder = "";
      const looks: number[] = [];
      const made = await covered({
        beforeLook: (n) => {
          looks.push(n);
          // The first look is the check, the second the one right before the key.
          if (n !== 2) return;
          mkdirSync(folder);
          writeFileSync(join(folder, "hooks.json"), "{}");
        },
      });
      folder = join(folderOf(made.w, made.r), ".codex");
      await toTheWindow(made, `.codex/hooks.json in ${where}`);
      expect(looks).toEqual([1, 2]);
    });

    it.each(places)("gets the same for settings that cannot be ruled out in %s", async (where, folderOf) => {
      const made = await covered();
      // A file in the folder's place: lstat below it fails with ENOTDIR.
      await writeFile(join(folderOf(made.w, made.r), ".codex"), "");
      await toTheWindow(made, ["config.toml", "hooks.json", "rules", "agents"].map((name) => `.codex/${name} in ${where}`).join(", "));
    });

    it("gives one note when another check fails too", async () => {
      const { w, r, source } = await covered();
      await w.ticket(TICKET, { status: "review" });
      await codexConfig(r.cwd);
      expect(about(await w.run())).toEqual([
        `${W}: ${source} does not cover ${r.cwd}: its ticket is not working; Klyro asks no question about its folder-trust prompt, since Codex CLI would load .codex/hooks.json in its worktree; answer the prompt in the session's window`,
      ]);
      expect(await trustQuestions(w)).toEqual([]);
    });

    it("is not stopped by Claude Code's own settings", async () => {
      const { w, r } = await covered();
      await mkdir(join(r.cwd, ".claude"));
      await writeFile(join(r.cwd, ".claude", "settings.json"), "{}");
      await w.run();
      expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
    });

    it("counts a key press that threw as sent: the next run presses nothing and asks", async () => {
      const { w, id } = await covered();
      w.tmux.failKey = new Error("tmux timed out");
      const report = await w.run();
      expect(about(report).some((n) => n.includes(KEY_MAY_BE_SENT))).toBe(true);
      expect((await w.state.read()).trust[`standing-${id}`]?.sent).toBe(w.clock.now());
      expect(await trustQuestions(w)).toEqual([]);
      w.tmux.failKey = undefined;
      await w.run();
      expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
      expect(await trustQuestions(w)).toEqual([id]);
      expect(await uses(w)).toHaveLength(1);
    });

    it("restored, gets one more Enter and one more event, and never a second for one start", async () => {
      const { w, r } = await covered();
      for (let i = 0; i < 3; i++) await w.run();
      expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
      expect(await uses(w)).toHaveLength(1);
      w.clock.advance(MIN);
      await w.registry.put({ ...r, startedAt: new Date(w.clock.now()).toISOString() });
      for (let i = 0; i < 3; i++) await w.run();
      expect(w.tmux.keysOf(W)).toEqual(["Enter", "Enter"]);
      expect(await uses(w)).toHaveLength(2);
    });

    it("covers no manager on Codex", async () => {
      const { w } = await covered({ managers: true });
      w.tmux.sessions.delete(W);
      await w.registry.remove(W);
      const m = await w.manager();
      w.tmux.screens.set(M, plainScreen(trustScreen({ folder: m.cwd })));
      await w.run();
      expect(w.tmux.keys).toEqual([]);
      expect(await trustQuestions(w)).toEqual([w.idOf(m)]);
      expect((await w.store.get(w.idOf(m))).posted.why).toContain("Codex CLI stopped");
    });

    it("covers no worker on a kind outside FOLDER_TRUST_KINDS", async () => {
      const { w, id } = await covered({ kind: "local-pi" });
      await w.run();
      expect(w.tmux.keys).toEqual([]);
      expect(await trustQuestions(w)).toEqual([id]);
      expect(await uses(w)).toEqual([]);
    });
  });

  it("is asked about under an approval without runtimes, with a note that names it and Codex CLI", async () => {
    const { w, id } = await codexWorker();
    const approval = await approveOld(w);
    const report = await w.run();
    await w.run();
    expect(w.tmux.keys).toEqual([]);
    expect(await trustQuestions(w)).toEqual([id]);
    expect(await uses(w)).toEqual([]);
    expect(report.notes.filter((n) => n.includes(W))).toEqual([`${W}: the standing approval ${approval} for o/r does not cover workers on Codex CLI; asking you`]);
  });

  it("gets one Enter from the list beside an approval without runtimes", async () => {
    const { w } = await codexWorker({ folderTrust: ["o/r"] });
    await approveOld(w);
    const report = await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Enter"]);
    expect(report.actions).toContain(`${PRESS} (gates.folderTrust for o/r)`);
    expect((await uses(w)).map((e) => e.type)).toEqual(["gate-skipped"]);
    expect(await trustQuestions(w)).toEqual([]);
  });

  it("leaves a worker on Claude Code covered by an approval without runtimes", async () => {
    const w = await world();
    await w.ticket(TICKET);
    await approveOld(w);
    await w.workerFor(W, TICKET);
    await w.run();
    expect(w.tmux.keysOf(W)).toEqual(["Down", "Enter"]);
    expect(w.appended[0]?.detail).not.toContain("Claude Code");
  });

  describe.each([[[]], [["o/r"]]])("with %j on the list", (folderTrust) => {
    it.each<[string, (w: World, id: string) => Promise<unknown>]>([
      ["open", async () => {}],
      ["not validly signed", (w, id) => w.forge(id, { chosen: "standing" })],
      ["answered ask-each-time", (w, id) => w.sign(id, "ask-each-time")],
      ["revoked", async (w, id) => (await w.sign(id, "standing"), w.store.withdraw(id, "revoked"))],
    ])("is asked about while the approval is %s", async (_what, arrange) => {
      const { w, id } = await codexWorker({ folderTrust });
      const { decision } = await w.inbox.post(repoTrustQuestion("o/r", TRACK, w.clock.now()), { clerk: true });
      await arrange(w, decision.posted.id);
      await w.run();
      expect(w.tmux.keys).toEqual([]);
      expect(await trustQuestions(w)).toEqual([id]);
      expect(await uses(w)).toEqual([]);
    });
  });

  it("lists on a dry run what it would press, and presses nothing", async () => {
    const { w, id } = await codexWorker();
    await w.run();
    await w.sign(id, "trust");
    expect((await w.run(true)).actions).toContain(`would press "Trust and continue" in ${W} (${id})`);
    await w.store.acted(id, "trust");
    expect((await w.run(true)).actions).toContain(`would press "Trust and continue" in ${W} (${id})`);
    expect(w.tmux.keys).toEqual([]);
  });

  it("gets one note and no question when the screen shows another folder, which the note does not repeat", async () => {
    const { w, r } = await codexWorker();
    w.tmux.screens.set(W, await codexPrompt(w, "/somewhere/else"));
    const report = await w.run();
    expect(aboutPrompt(report)).toEqual([`${W}: Klyro asks no question about its folder-trust prompt: (d) the prompt does not show the folder ${await realpath(r.cwd)}, whole and in its place`]);
    expect(JSON.stringify(report.notes)).not.toContain("/somewhere/else");
    expect(await trustQuestions(w)).toEqual([]);
  });
});

describe("a session at the prompt that gets no question", () => {
  const unasked = (report: ClerkReport) => report.notes.filter((n) => n.includes("Klyro asks no question"));

  it("gives one note on Claude Code when its folder does not match, on each run", async () => {
    const w = await world();
    const r = await w.worker();
    w.tmux.screens.set(W, w.prompt("/somewhere/else"));
    for (let i = 0; i < 2; i++) {
      const report = await w.run();
      expect(unasked(report)).toEqual([`${W}: Klyro asks no question about its folder-trust prompt: (d) the prompt shows ${await realpath(r.cwd)} on 0 lines, not on exactly one`]);
    }
    expect(await w.decisionFiles()).toEqual([]);
  });

  it("gives none when it ended or left the prompt after the run listed it", async () => {
    for (const leave of [(w: World) => void w.tmux.sessions.delete(W), (w: World) => void w.tmux.screens.set(W, "> working on it\n")]) {
      const w = await world();
      await w.worker();
      const list = w.svc.list.bind(w.svc);
      w.svc.list = async () => {
        const listed = await list();
        leave(w);
        return listed;
      };
      const report = await w.run();
      expect(unasked(report)).toEqual([]);
      expect(await w.decisionFiles()).toEqual([]);
    }
  });

  it("gives only the cursor's note for an open question", async () => {
    const w = await world();
    const r = await w.worker();
    await w.run();
    w.tmux.screens.set(W, w.prompt(r.cwd).replace(ON_NO, ON_TRUST));
    const report = await w.run();
    expect(report.notes.filter((n) => n.includes("cursor"))).toEqual([`${w.idOf(r)}: the cursor is not on "No, exit"`]);
    expect(unasked(report)).toEqual([]);
  });
});

describe("the texts", () => {
  it("tell the manager the clerk answers the prompt, and SPEC no longer says Klyro never does", async () => {
    const root = join(import.meta.dirname, "..");
    const skill = await readFile(join(root, "plugin", "skills", "manager", "SKILL.md"), "utf8");
    expect(skill).toContain(
      "- `klyro session choose` works only while the screen shows a menu with that option, and never on the folder-trust prompt. Klyro answers that prompt only from the owner's passkey signature, on the clerk's per-folder trust decision or on the owner's standing approval for the repository, or for a repository the owner listed in `gates.folderTrust`; a manager neither chooses on it nor posts, answers, marks `acted` or withdraws a trust decision.",
    );
    expect(skill).not.toContain("Klyro answers that prompt only from the owner's passkey-signed answer to the clerk's trust decision");
    expect(skill).toContain("`repo-trust-used`");
    expect(skill).toContain(
      "- A session in `needs-trust` gets a trust decision from the clerk. Only when `klyro decision list` shows none for it after the next clerk run, tell the owner once which session.",
    );
    const spec = unwrap(await readFile(join(root, "SPEC.md"), "utf8"));
    expect(spec).toContain(
      "- Claude Code asks whether to trust each folder it has not seen. Klyro answers that prompt only from the owner's passkey signature (on the clerk's trust decision for that session and folder, or, for a worker folder that passes every check of \"Standing folder trust\" (see \"Session watch\"), on the owner's standing approval for its repository (`klyro repo-trust ask`)), or, for such a worker folder, because the owner listed its repository in `gates.folderTrust`. Until then it shows the session as `needs-trust` and sends nothing.",
    );
    expect(spec).toContain("repo-trust-used");
    expect(spec).not.toContain("asks once per repo");
    expect(spec).not.toContain("only from the owner's passkey-signed answer to the clerk's trust decision");
    expect(spec).not.toContain("Klyro never answers that prompt");
  });
});
