import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectPlatform, UnsupportedPlatformError } from "../src/platform/index.js";
import { createLaunchdScheduler, parseLaunchctlPrint, renderPlist } from "../src/platform/launchd.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

describe("renderPlist", () => {
  it("renders an interval job with escaped arguments and logs", () => {
    const plist = renderPlist(
      { name: "clerk", program: ["/usr/bin/node", "/opt/klyro/cli.js", "clerk", "--note=a&b<c>"], intervalSeconds: 600, env: { PATH: "/usr/bin" } },
      "/logs",
    );
    expect(plist).toContain("<string>dev.klyro.clerk</string>");
    expect(plist).toContain("<string>--note=a&amp;b&lt;c&gt;</string>");
    expect(plist).toContain("<key>StartInterval</key>\n  <integer>600</integer>");
    expect(plist).toContain("<key>EnvironmentVariables</key>");
    expect(plist).toContain("<string>/logs/clerk.err.log</string>");
    expect(plist).not.toContain("KeepAlive");
  });

  it("keeps a job without an interval alive", () => {
    const plist = renderPlist({ name: "web", program: ["/usr/bin/node", "server.js"] }, "/logs");
    expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(plist).not.toContain("StartInterval");
  });

  it("never runs a job at background priority, and gives interactive priority only to a job that asks for it", () => {
    const type = (plist: string) => /<key>ProcessType<\/key>\s*<string>(\w+)<\/string>/.exec(plist)?.[1];
    expect(type(renderPlist({ name: "inbox", program: ["/bin/x"], priority: "interactive" }, "/logs"))).toBe("Interactive");
    expect(type(renderPlist({ name: "web", program: ["/bin/x"] }, "/logs"))).toBe("Standard");
    expect(type(renderPlist({ name: "runner", program: ["/bin/x"], intervalSeconds: 900 }, "/logs"))).toBe("Standard");
  });

  it("refuses unsafe names, bad intervals, bare program names and secrets", () => {
    expect(() => renderPlist({ name: "../evil", program: ["/bin/x"] }, "/logs")).toThrow(/Invalid job name/);
    expect(() => renderPlist({ name: "ok", program: ["/bin/x"], intervalSeconds: 0 }, "/logs")).toThrow(/positive whole number/);
    expect(() => renderPlist({ name: "ok", program: ["node"] }, "/logs")).toThrow(/absolute path/);
    expect(() => renderPlist({ name: "ok", program: ["/bin/x"], env: { GITHUB_TOKEN: "t" } }, "/logs")).toThrow(/looks like a secret/);
  });
});

describe("launchd scheduler", () => {
  async function setup(handler: Parameters<typeof fakeRunner>[0] = (_, args) => ({ code: args[0] === "print" ? 113 : 0 })) {
    const agentsDir = await tempDir();
    const logsDir = join(await tempDir(), "state", "logs");
    const { run, calls } = fakeRunner(handler);
    const clock = new FakeClock();
    const scheduler = createLaunchdScheduler({ run, agentsDir, logsDir, uid: 501, clock });
    return { clock, scheduler, calls, agentsDir, logsDir };
  }

  it("writes the plist, creates the log directory and reloads the job", async () => {
    const { scheduler, calls, agentsDir, logsDir } = await setup();
    await scheduler.install({ name: "clerk", program: ["/bin/true"], intervalSeconds: 600 });
    const file = join(agentsDir, "dev.klyro.clerk.plist");
    expect(await readFile(file, "utf8")).toContain("dev.klyro.clerk");
    expect((await stat(file)).mode & 0o777).toBe(0o644);
    expect((await stat(logsDir)).mode & 0o777).toBe(0o700);
    expect(calls).toEqual([
      { program: "launchctl", args: ["bootout", "gui/501/dev.klyro.clerk"] },
      { program: "launchctl", args: ["print", "gui/501/dev.klyro.clerk"] },
      { program: "launchctl", args: ["bootstrap", "gui/501", file] },
    ]);
  });

  it("starts a job again only once the running one has stopped", async () => {
    let looks = 0;
    const { scheduler, calls } = await setup((_, args) => {
      if (args[0] === "print") return { code: ++looks < 4 ? 0 : 113 };
      if (args[0] === "bootstrap") return { code: looks < 4 ? 5 : 0 };
      return { code: 0 };
    });
    await scheduler.install({ name: "inbox", program: ["/bin/true"] });
    expect(calls.map((c) => c.args[0])).toEqual(["bootout", "print", "print", "print", "print", "bootstrap"]);
  });

  it("tries a refused start again", async () => {
    let starts = 0;
    const { scheduler } = await setup((_, args) => (args[0] === "bootstrap" ? { code: ++starts < 3 ? 5 : 0 } : { code: 3 }));
    await scheduler.install({ name: "inbox", program: ["/bin/true"] });
    expect(starts).toBe(3);
  });

  it("reports a failed bootstrap", async () => {
    const { scheduler } = await setup((_, args) =>
      args[0] === "bootstrap" ? { code: 5, stderr: "Bootstrap failed: 5: Input/output error\n" } : { code: 0 },
    );
    await expect(scheduler.install({ name: "clerk", program: ["/bin/true"] })).rejects.toThrow(
      /bootstrap dev\.klyro\.clerk failed \(5\): Bootstrap failed/,
    );
  });

  it("stops waiting after 15 seconds and reports the fifth refused start, on one line", async () => {
    const { scheduler, calls, clock } = await setup((_, args) =>
      args[0] === "bootstrap" ? { code: 5, stderr: "Bootstrap failed: 5: Input/output error\nTry re-running the command as root for richer errors.\n" } : { code: 0 },
    );
    const from = clock.now();
    await expect(scheduler.install({ name: "inbox", program: ["/bin/true"] })).rejects.toThrow(/failed \(5\): Bootstrap failed: 5: Input\/output error$/);
    const count = (command: string) => calls.filter((c) => c.args[0] === command).length;
    // A look every 200 ms for 15 s, and the one that finds the time is up; then 4 waits of a second between the tries.
    expect(count("print")).toBe(76);
    expect(count("bootstrap")).toBe(5);
    expect(clock.now() - from).toBe(15_000 + 4_000);
  });

  it("reports a start that fails for another reason at once", async () => {
    const { scheduler, calls, clock } = await setup((_, args) => ({ code: args[0] === "bootstrap" ? 1 : 3 }));
    await expect(scheduler.install({ name: "inbox", program: ["/bin/true"] })).rejects.toThrow(/failed \(1\)/);
    expect(calls.filter((c) => c.args[0] === "bootstrap")).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("uninstalls by booting out and removing the plist", async () => {
    const { scheduler, calls, agentsDir } = await setup();
    await scheduler.install({ name: "clerk", program: ["/bin/true"] });
    await scheduler.uninstall("clerk");
    await expect(stat(join(agentsDir, "dev.klyro.clerk.plist"))).rejects.toThrow();
    expect(calls.at(-1)).toEqual({ program: "launchctl", args: ["bootout", "gui/501/dev.klyro.clerk"] });
  });

  it("reads status from launchctl print", async () => {
    const { scheduler } = await setup((_, args) =>
      args[0] === "print" ? { code: 0, stdout: "\tstate = running\n\tlast exit code = 0\n" } : { code: 0 },
    );
    await scheduler.install({ name: "clerk", program: ["/bin/true"] });
    expect(await scheduler.status("clerk")).toEqual({ name: "clerk", installed: true, loaded: true, running: true, lastExitCode: 0 });
  });
});

describe("parseLaunchctlPrint", () => {
  it("handles a job that is not loaded and one that last failed", () => {
    expect(parseLaunchctlPrint("x", false, undefined)).toEqual({ name: "x", installed: false, loaded: false, running: false });
    expect(parseLaunchctlPrint("x", true, "state = not running\nlast exit code = 78: EX_CONFIG\n")).toMatchObject({
      running: false,
      lastExitCode: 78,
    });
  });
});

describe("detectPlatform", () => {
  it("returns macOS with launchd and caffeinate", async () => {
    const paths = await tempPaths();
    const platform = detectPlatform({ platform: "darwin", run: fakeRunner(() => ({})).run, paths, home: "/Users/me", uid: 501 });
    expect(platform.name).toBe("macos");
    expect(platform.scheduler.kind).toBe("launchd");
    expect(platform.keepAwake.wrap(["claude", "-p"])).toEqual(["/usr/bin/caffeinate", "-i", "claude", "-p"]);
  });

  it("returns Linux with systemd user units and systemd-inhibit, and refuses other platforms", async () => {
    const paths = await tempPaths();
    const run = fakeRunner(() => ({})).run;
    const linux = detectPlatform({ platform: "linux", run, paths, home: "/home/me", uid: 1000 });
    expect(linux.name).toBe("linux");
    expect(linux.scheduler.kind).toBe("systemd");
    expect(linux.keepAwake.wrap(["claude"])).toEqual([
      "systemd-inhibit",
      "--what=idle:sleep",
      "--who=klyro",
      "--why=a Klyro session is working",
      "--mode=block",
      "claude",
    ]);
    expect(() => detectPlatform({ platform: "win32", run, paths })).toThrow(UnsupportedPlatformError);
  });
});
