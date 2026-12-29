import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SignInPlan } from "../src/runtimes/sign-in.js";
import { GITHUB_TOKEN_VARIABLES } from "../src/secrets.js";
import { LAST_OUTPUT_MS, SIGN_IN_ERRORS, SIGN_IN_LIMIT_MS, SIGN_IN_POLL_MS, SignInTmux } from "../src/sessions/sign-in-terminal.js";
import { ATTACH_TIMEOUT_MS } from "../src/sessions/tmux-control.js";
import { tempDir } from "./helpers.js";
import { FakeSignInTmux, ManualTimers, settle, until } from "./sign-in-rig.js";

const NAME = "sign-in-0123456789abcdef";
const SIZE = { cols: 90, rows: 30 };
const OWN: SignInPlan = { program: "cx-cli", args: ["login"], env: {}, folder: null, sentence: "" };

function rig(env: Record<string, string> = {}) {
  const tmux = new FakeSignInTmux();
  const timers = new ManualTimers();
  const logged: string[] = [];
  const server = new SignInTmux({ run: tmux.run, spawn: tmux.spawn, env, home: "/home/owner", after: timers.after, log: (line) => void logged.push(line) });
  const open = (plan: SignInPlan = OWN, session = NAME, keepsUp = () => true) => {
    const told: Array<string | { ended: number | null } | { error: string }> = [];
    const screen = server.open({ id: "cx", session, plan, size: SIZE }, {
      output: (data) => {
        if (!keepsUp()) return false;
        told.push(data.toString());
        return true;
      },
      ended: (code) => void told.push({ ended: code }),
      failed: (error) => void told.push({ error }),
    });
    let over = false;
    void screen.done.then(() => (over = true));
    return { screen, told, over: () => over };
  };
  return { tmux, timers, logged, server, open };
}
/** Holds a step back until it is let go. */
function held() {
  let go: () => void = () => {};
  const wait = new Promise<undefined>((resolve) => (go = () => resolve(undefined)));
  return { wait, go };
}
const kills = (tmux: FakeSignInTmux) => tmux.of("kill-session").length;

describe("starting a sign-in in tmux", () => {
  it("sets remain-on-exit and starts the program without a shell in one call, then attaches, on a server of its own", async () => {
    const { tmux, open } = rig({ PATH: "/bin" });
    const folder = join(await tempDir(), "codex-home");
    const { told } = open({ ...OWN, args: ["login", "--x y"], env: { CODEX_HOME: folder }, folder });
    await until(() => told.length > 0);
    const server = ["-L", "klyro-sign-in", "-f", "/dev/null"];
    expect(tmux.calls.map((call) => call.args)).toEqual([
      [...server, "set-option", "-g", "-w", "remain-on-exit", "on", ";", "new-session", "-d", "-s", NAME, "-c", "/home/owner", "-x", "90", "-y", "30", "-e", `CODEX_HOME=${folder}`, "--", "cx-cli", "login", "--x y"],
      [...server, "-C", "attach-session", "-t", `=${NAME}`],
    ]);
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect(told).toEqual([expect.stringContaining("https://example.com/device")]);
  });

  it("gives every call one environment, with the owner's own runtime variables and none of a plan's", async () => {
    const dropped = Object.fromEntries(["TMUX", "TMUX_PANE", "LINEAR_API_KEY", ...GITHUB_TOKEN_VARIABLES].map((name) => [name, "fixture"]));
    for (const own of [{ CODEX_HOME: "/a" }, {}]) {
      const { tmux, timers, server, open } = rig({ PATH: "/bin", ...dropped, ...own });
      const folder = join(await tempDir(), "codex-home");
      await server.clear();
      const { screen, told } = open({ ...OWN, env: { CODEX_HOME: folder }, folder });
      const other = open(OWN, "sign-in-fedcba9876543210");
      await until(() => told.length > 0 && other.told.length > 0);
      await timers.fire(SIGN_IN_POLL_MS);
      screen.end();
      await screen.done;
      for (const step of ["kill-server", "new-session", "attach-session", "list-panes", "kill-session"]) expect(tmux.of(step).length, step).toBeGreaterThan(0);
      for (const call of tmux.calls) {
        expect(call.env).toEqual({ PATH: "/bin", ...own });
        expect(call.args.slice(0, 4)).toEqual(["-L", "klyro-sign-in", "-f", "/dev/null"]);
      }
    }
  });

  it("uses the newest size, drops keys before the first screen and passes on those after it", async () => {
    const { tmux, open } = rig();
    const hold = held();
    tmux.answers["new-session"] = () => hold.wait;
    const { screen } = open();
    await settle();
    screen.resize({ cols: 100, rows: 40 });
    screen.input(Buffer.from("early"));
    hold.go();
    await settle();
    expect(tmux.of("new-session")).toHaveLength(1);
    expect(tmux.clients[0]?.lines[0]).toBe("refresh-client -C 100x40");
    expect(tmux.clients[0]?.lines.some((line) => line.startsWith("send-keys"))).toBe(false);
    screen.input(Buffer.from("y\r"));
    screen.resize({ cols: 80, rows: 24 });
    expect(tmux.clients[0]?.lines.slice(-2)).toEqual(["send-keys -t %3 -H 79 0d", "refresh-client -C 80x24"]);
  });
});

describe("the end of the program", () => {
  it.each([["0|0", 0], ["1|0", 0], ["1|1", 1], ["1|", null], ["1", null], ["1|nonsense", null]])("reads %s", async (state, code) => {
    const { tmux, timers, open } = rig();
    const { told, over } = open();
    await settle();
    tmux.sessions.set(NAME, state);
    await timers.fire(SIGN_IN_POLL_MS);
    if (state.startsWith("0")) {
      expect([told.length, over(), timers.count(SIGN_IN_POLL_MS)]).toEqual([1, false, 1]);
      return;
    }
    expect(told.slice(1)).toEqual([{ ended: code }]);
    expect([over(), kills(tmux), tmux.sessions.size, timers.count(SIGN_IN_LIMIT_MS)]).toEqual([true, 1, 0, 0]);
  });

  it("hands on what comes after tmux said that the pane is dead, then the end, and nothing after it", async () => {
    const { tmux, timers, open } = rig();
    const { told } = open();
    await settle();
    tmux.sessions.set(NAME, "1|0");
    tmux.onCommand = (client, line) => {
      if (line.includes("settled")) client.output("Signed in\n");
    };
    await timers.fire(SIGN_IN_POLL_MS);
    tmux.clients[0]?.output("late");
    tmux.clients[0]?.exit();
    await settle();
    expect(told.slice(1)).toEqual(["Signed in\n", { ended: 0 }]);
  });

  it("waits for the attach of a program that ended before it, and is told when that fails", async () => {
    for (const fails of [false, true]) {
      const { tmux, timers, open } = rig();
      tmux.silent = true;
      const { told } = open();
      await settle();
      tmux.sessions.set(NAME, "1|1");
      await timers.fire(SIGN_IN_POLL_MS);
      expect(told).toEqual([]);
      if (fails) await timers.fire(ATTACH_TIMEOUT_MS);
      else tmux.clients[0]?.exit();
      await settle();
      expect(told).toEqual([{ ended: 1 }]);
      expect(kills(tmux)).toBe(1);
    }
  });

  it("is what the page hears when the control client ends after it, also before tmux was asked", async () => {
    const { tmux, open } = rig();
    const { told } = open();
    await settle();
    tmux.clients[0]?.output("bye");
    tmux.sessions.set(NAME, "1|0");
    tmux.clients[0]?.exit();
    await settle();
    expect(told.slice(1)).toEqual(["bye", { ended: 0 }]);
  });

  it.each(["client", "poll"] as const)("tells the page that another Klyro server may have ended it, when the whole tmux server went (%s)", async (heard) => {
    const { tmux, timers, open } = rig();
    const { told } = open();
    await settle();
    // As the `kill-server` of another `klyro inbox serve` leaves it.
    tmux.sessions.clear();
    if (heard === "client") tmux.clients[0]?.exit();
    else await timers.fire(SIGN_IN_POLL_MS);
    await settle();
    expect(told.slice(1)).toEqual([{ error: expect.stringContaining("another Klyro server started") }]);
  });

  it("does not wait for ever for a tmux that no longer answers", async () => {
    const { tmux, timers, open } = rig();
    const { told } = open();
    await settle();
    tmux.silent = true;
    tmux.sessions.set(NAME, "1|0");
    await timers.fire(SIGN_IN_POLL_MS);
    expect(told).toHaveLength(1);
    await timers.fire(LAST_OUTPUT_MS);
    expect(told.slice(1)).toEqual([{ ended: 0 }]);
  });
});

describe("the end of the sign-in", () => {
  it("kills the session once, however often it is ended, and tells the page nothing more", async () => {
    const { tmux, open, timers } = rig();
    const { screen, told, over } = open();
    await settle();
    screen.end();
    // At once, not after something else.
    expect(kills(tmux)).toBe(1);
    screen.end();
    await settle();
    tmux.clients[0]?.output("late");
    expect([over(), told.length, kills(tmux), tmux.sessions.size, timers.count(SIGN_IN_POLL_MS)]).toEqual([true, 1, 1, 0, 0]);
  });

  it("ends after 10 minutes with an error", async () => {
    const { tmux, timers, open } = rig();
    const { told } = open();
    await settle();
    await timers.fire(SIGN_IN_LIMIT_MS);
    expect(told.slice(1)).toEqual([{ error: "the sign-in was ended after 10 minutes" }]);
    expect([kills(tmux), tmux.sessions.size]).toEqual([1, 0]);
  });

  it("starts nothing when it ended while the folder was made", async () => {
    const { tmux, open } = rig();
    const { screen } = open({ ...OWN, folder: join(await tempDir(), "codex-home") });
    screen.end();
    await screen.done;
    expect(tmux.calls).toEqual([]);
  });

  it("kills the session tmux made after the end, and attaches to none", async () => {
    const { tmux, open } = rig();
    const hold = held();
    tmux.answers["new-session"] = () => hold.wait;
    const { screen, over } = open();
    await settle();
    screen.end();
    await settle();
    expect([over(), kills(tmux)]).toEqual([false, 0]);
    hold.go();
    await screen.done;
    expect([kills(tmux), tmux.sessions.size, tmux.clients.length]).toEqual([1, 0, 0]);
  });

  it("kills the session and lets the client go when it ended during the attach", async () => {
    const { tmux, open } = rig();
    tmux.silent = true;
    const { screen, told } = open();
    await settle();
    screen.end();
    await screen.done;
    await settle();
    expect([kills(tmux), tmux.sessions.size, tmux.clients[0]?.ended, told]).toEqual([1, 0, true, []]);
  });

  it("logs a kill that failed once, is over all the same, and tries it once more before the next start", async () => {
    const { tmux, logged, open } = rig();
    const { screen } = open();
    await settle();
    tmux.answers["kill-session"] = () => ({ code: 1, stderr: "lost server MARKER" });
    screen.end();
    await screen.done;
    expect(logged).toEqual(["sign-in of cx: the end of its tmux session failed"]);
    delete tmux.answers["kill-session"];
    const before = tmux.calls.length;
    open(OWN, "sign-in-fedcba9876543210");
    await settle();
    expect(tmux.calls.slice(before, before + 2).map((call) => call.args[4])).toEqual(["kill-session", "set-option"]);
    expect([...tmux.sessions.keys()]).toEqual(["sign-in-fedcba9876543210"]);
    open(OWN, "sign-in-1111111111111111");
    await settle();
    expect(kills(tmux)).toBe(2);
  });
});

describe("a failure", () => {
  const MARKER = "MARKER-from-tmux";

  it("says which step failed in a fixed sentence, on the page and in the log", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "file"), "");
    const cases: Array<[keyof typeof SIGN_IN_ERRORS, (r: ReturnType<typeof rig>) => Promise<ReturnType<ReturnType<typeof rig>["open"]>>]> = [
      ["folder", async (r) => r.open({ ...OWN, folder: join(dir, "file", MARKER) })],
      ["start", async (r) => {
        r.tmux.answers["new-session"] = () => ({ code: 1, stderr: MARKER });
        return r.open();
      }],
      ["attach", async (r) => {
        r.tmux.silent = true;
        const opened = r.open();
        await settle();
        await r.timers.fire(ATTACH_TIMEOUT_MS);
        return opened;
      }],
      ["gone", async (r) => {
        const opened = r.open();
        await settle();
        r.tmux.clients[0]?.exit();
        return opened;
      }],
      ["question", async (r) => {
        const opened = r.open();
        await settle();
        r.tmux.answers["list-panes"] = () => ({ code: 1, stderr: MARKER });
        await r.timers.fire(SIGN_IN_POLL_MS);
        return opened;
      }],
      ["question", async (r) => {
        const opened = r.open();
        await settle();
        r.tmux.answers["list-panes"] = () => Promise.reject(new Error(MARKER));
        await r.timers.fire(SIGN_IN_POLL_MS);
        return opened;
      }],
      ["behind", async (r) => {
        let keepsUp = true;
        const opened = r.open(OWN, NAME, () => keepsUp);
        await settle();
        keepsUp = false;
        r.tmux.clients[0]?.output(MARKER);
        return opened;
      }],
    ];
    for (const [step, run] of cases) {
      const r = rig();
      const { told, screen } = await run(r);
      await screen.done;
      expect(told.filter((entry) => typeof entry !== "string"), step).toEqual([{ error: SIGN_IN_ERRORS[step] }]);
      expect(r.logged, step).toEqual([expect.stringMatching(/^sign-in of cx: [a-z ]+ failed$/)]);
      expect(r.tmux.sessions.size, step).toBe(0);
      expect(JSON.stringify([told, r.logged]), step).not.toContain(MARKER);
    }
  });
});

describe("the tmux server of the sign-ins", () => {
  it.each([
    [{ code: 0 }, 0],
    [{ code: 127, stderr: "tmux: not found" }, 0],
    [{ code: 1, stderr: "no server running on /tmp/x" }, 0],
    [{ code: 1, stderr: "" }, 1],
    [{ code: 124, stderr: "MARKER timed out" }, 1],
  ])("is ended, and %o never throws", async (answer, lines) => {
    const { tmux, logged, server } = rig();
    tmux.answers["kill-server"] = () => answer;
    await server.clear();
    expect(tmux.calls.map((call) => call.args)).toEqual([["-L", "klyro-sign-in", "-f", "/dev/null", "kill-server"]]);
    expect(logged).toHaveLength(lines);
    expect(logged.join()).not.toContain("MARKER");
  });
});

it("writes nothing it is shown or sent to a file", async () => {
  const state = await tempDir();
  await mkdir(join(state, "logs"));
  const { tmux, open } = rig();
  const { screen, told } = open({ ...OWN, folder: join(state, "codex-home") });
  await until(() => told.length > 0);
  tmux.clients[0]?.output("PRINTED-MARKER");
  screen.input(Buffer.from("TYPED-MARKER"));
  screen.end();
  await screen.done;
  for (const entry of await readdir(state, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) expect(await readFile(join(entry.parentPath, entry.name), "utf8")).not.toContain("MARKER");
  }
});

it("says what a test waited for in vain", async () => {
  const never = false;
  await expect(until(() => never, 1)).rejects.toThrow(/^waited 1 ms in vain for .*never/);
});
