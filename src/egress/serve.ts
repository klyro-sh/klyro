import type { BigIntStats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { After, Clock } from "../clock.js";
import { isNotFound } from "../fsutil.js";
import { SAFE_NAME } from "../sessions/activity.js";
import { type EgressProxy, type EgressProxyOptions, startEgressProxy } from "./proxy.js";
import { EgressLog, errorCode } from "./serve-log.js";
import { egressFile, type EgressFileContent, type EgressFileRead, type EgressFileSystem, readEgressFile } from "./session-file.js";

/**
 * Runs one instance of the egress proxy per session (SPEC.md "The egress
 * proxy"). The sessions' files are the only input: each scan compares them
 * with the open instances, and closes and opens what differs.
 */

const SCAN_EVERY_MS = 1_000;
/** What all closes of a scan, or of the shutdown, get together. */
const CLOSE_MS = 2_000;

export interface EgressServerDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  /** Writes one line of the log, with its line end. */
  readonly write: (text: string) => void;
  /** `startEgressProxy`, unless a test passes its own. */
  readonly start?: (options: EgressProxyOptions) => Promise<EgressProxy>;
  readonly files?: EgressFileSystem;
  /** The names in a folder. */
  readonly list?: (dir: string) => Promise<string[]>;
  /** The time limit of the closes. Its timer must keep the process alive: a close that hangs may leave nothing else that does. */
  readonly after?: After;
}

interface Instance extends EgressFileContent {
  readonly proxy: EgressProxy;
  /** Cleared when it closes: what it reports after that is of no use. */
  readonly reporting: { on: boolean };
}

interface Session {
  /** The last read, and the stat of the handle it came from. */
  last?: { readonly stat: BigIntStats; readonly read: EgressFileRead } | undefined;
  instance?: Instance | undefined;
  /** The port it opened, kept while its file names it, also when opening it again failed. */
  owns?: number | undefined;
}

/** What a scan found for one session; `error` is one of the machine, which leaves the session as it is. */
type Found = EgressFileRead | { readonly kind: "error"; readonly code: string } | { readonly kind: "conflict"; readonly port: number };

const keepAliveAfter: After = (ms, fn) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

const unchanged = (a: BigIntStats, b: BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

const sameContent = (a: EgressFileContent, b: EgressFileContent): boolean =>
  a.port === b.port && a.token === b.token && a.hosts.length === b.hosts.length && a.hosts.every((host, i) => host === b.hosts[i]);

export class EgressServer {
  readonly log: EgressLog;
  private readonly sessions = new Map<string, Session>();
  private stopped = false;

  constructor(private readonly deps: EgressServerDeps) {
    this.log = new EgressLog(deps.clock, deps.write);
  }

  /** Scans until `stop` resolves, then closes every instance. It never waits for a scan that is still running. */
  async run(stop: Promise<void>): Promise<void> {
    this.log.event("egress proxy started");
    void this.loop(stop);
    await stop;
    await this.shutdown();
  }

  private async loop(stop: Promise<void>): Promise<void> {
    while (!this.stopped) {
      try {
        await this.scan();
      } catch (error) {
        this.log.event(`a scan failed: ${errorCode(error)}`);
      }
      await Promise.race([this.deps.clock.sleep(SCAN_EVERY_MS), stop]);
    }
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    await this.closeAll([...this.sessions.keys()]);
    this.log.end();
  }

  /** Compares the files with the open instances once: all reads, then all closes, then all opens. */
  async scan(): Promise<void> {
    this.log.tick();
    let names: string[];
    try {
      names = (await this.names()).filter((name) => SAFE_NAME.test(name));
      this.log.fine();
    } catch (error) {
      this.log.problem(`error of the machine: the sessions cannot be listed: ${errorCode(error)}`);
      await this.closeGone();
      return;
    }

    const found = new Map<string, Found>();
    for (const name of new Set([...names, ...this.sessions.keys()])) {
      if (this.stopped) return;
      found.set(name, await this.read(name));
    }
    this.findConflicts(found);
    if (this.stopped) return;

    const toClose: string[] = [];
    for (const [name, now] of found) {
      const session = this.of(name);
      if (now.kind === "error") {
        this.log.problem(`error of the machine: ${now.code}`, name);
        continue;
      }
      if (now.kind === "bad") this.log.problem(`bad file: ${now.reason}`, name);
      if (now.kind === "conflict") this.log.problem(`bad file: another session's file names port ${now.port} too`, name);
      if (now.kind !== "ok" || now.port !== session.owns) session.owns = undefined;
      if (session.instance !== undefined && (now.kind !== "ok" || !sameContent(now, session.instance))) toClose.push(name);
    }
    await this.closeAll(toClose);
    if (this.stopped) return;

    for (const [name, now] of found) if (now.kind === "missing") this.sessions.delete(name);
    this.log.keepOnly(new Set(this.sessions.keys()));
    await Promise.all([...found].map(([name, now]) => (now.kind === "ok" ? this.open(name, now) : undefined)));
  }

  private async names(): Promise<string[]> {
    try {
      return await (this.deps.list ?? readdir)(join(this.deps.stateDir, "sessions"));
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  /** Closes the instances whose file is gone, which needs no file descriptor. */
  private async closeGone(): Promise<void> {
    const gone: string[] = [];
    for (const [name, session] of this.sessions) {
      if (session.instance !== undefined && (await this.stat(name)) === "missing") gone.push(name);
    }
    if (this.stopped) return;
    await this.closeAll(gone);
    if (this.stopped) return;
    for (const name of gone) {
      this.sessions.delete(name);
      this.log.forget(name);
    }
  }

  private async stat(name: string): Promise<BigIntStats | "missing" | undefined> {
    try {
      return await lstat(egressFile(this.deps.stateDir, name), { bigint: true });
    } catch (error) {
      return isNotFound(error) ? "missing" : undefined;
    }
  }

  private async read(name: string): Promise<Found> {
    const stat = await this.stat(name);
    if (stat === "missing") return { kind: "missing" };
    const session = this.of(name);
    if (stat !== undefined && session.last !== undefined && unchanged(stat, session.last.stat)) return session.last.read;
    session.last = undefined;
    try {
      const read = await readEgressFile(this.deps.stateDir, name, this.deps.files);
      if (read.kind !== "missing" && read.stat !== undefined) session.last = { stat: read.stat, read };
      return read;
    } catch (error) {
      return { kind: "error", code: errorCode(error) };
    }
  }

  /** Of the files that name one port, only that of the session that owns it stays good. */
  private findConflicts(found: Map<string, Found>): void {
    const claims = new Map<number, string[]>();
    for (const [name, now] of found) {
      // A file that could not be read this time still holds the port its session owns.
      const port = now.kind === "ok" ? now.port : now.kind === "error" ? this.of(name).owns : undefined;
      if (port !== undefined) claims.set(port, [...(claims.get(port) ?? []), name]);
    }
    for (const [port, names] of claims) {
      if (names.length < 2) continue;
      for (const name of names) {
        if (this.of(name).owns !== port) found.set(name, { kind: "conflict", port });
      }
    }
  }

  private async open(name: string, { port, token, hosts }: EgressFileContent): Promise<void> {
    const session = this.of(name);
    if (session.instance !== undefined) return this.log.fine(name);
    const reporting = { on: true };
    let started = false;
    let proxy: EgressProxy;
    try {
      proxy = await (this.deps.start ?? startEgressProxy)({
        port,
        token,
        hosts,
        onRefusal: (refusal) => {
          if (reporting.on) this.log.refusal(name, refusal);
        },
        // Before the start settled, the code is that of the failed listen, which the rejection tells too.
        onError: (code) => {
          if (reporting.on && started) this.log.error(name, code);
        },
      });
    } catch (error) {
      reporting.on = false;
      if (!this.stopped) this.log.problem(`port ${port} failed to open: ${errorCode(error)}`, name);
      return;
    }
    started = true;
    if (this.stopped) {
      reporting.on = false;
      await proxy.close().catch(() => {});
      return;
    }
    session.instance = { port, token, hosts, proxy, reporting };
    session.owns = port;
    this.log.fine(name);
    this.log.event(`port ${port} opened`, name);
  }

  /** Closes the instances of these sessions at once, and gives them all together `CLOSE_MS`. Never rejects. */
  private async closeAll(names: readonly string[]): Promise<void> {
    const closing: Promise<void>[] = [];
    let cancel = (): void => {};
    const late = new Promise<"late">((resolve) => {
      if (names.length > 0) cancel = (this.deps.after ?? keepAliveAfter)(CLOSE_MS, () => resolve("late"));
    });
    for (const name of names) {
      const session = this.of(name);
      const { instance } = session;
      if (instance === undefined) continue;
      session.instance = undefined;
      instance.reporting.on = false;
      const closed = (async () => instance.proxy.close())().then(
        () => "closed",
        (error: unknown) => `failed to close: ${errorCode(error)}`,
      );
      closing.push(
        Promise.race([closed, late]).then((how) => this.log.event(`port ${instance.port} ${how === "late" ? `did not close within ${CLOSE_MS / 1_000} seconds` : how}`, name)),
      );
    }
    await Promise.all(closing);
    cancel();
  }

  private of(name: string): Session {
    let session = this.sessions.get(name);
    if (session === undefined) {
      session = {};
      this.sessions.set(name, session);
    }
    return session;
  }
}
