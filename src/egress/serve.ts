import type { BigIntStats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { After, Clock } from "../clock.js";
import { isNotFound } from "../fsutil.js";
import { SAFE_NAME } from "../sessions/activity.js";
import { createEgressAuthority, type EgressAuthority } from "./authority.js";
import { AuthorityFiles, type ReadAuthorities } from "./authority-files.js";
import { MisuseRecorder } from "./misuse.js";
import { type EgressProxy, type EgressProxyOptions, startEgressProxy } from "./proxy.js";
import { EgressLog, errorCode } from "./serve-log.js";
import { type EgressSecretSources, sessionSecrets, SharedStoreReader } from "./serve-secrets.js";
import { egressFile, type EgressFileContent, type EgressFileRead, type EgressFileSystem, readEgressFile, sameEgressContent } from "./session-file.js";
import type { EgressSecrets } from "./tls-end.js";

/**
 * Runs one instance of the egress proxy per session (SPEC.md "The egress
 * proxy"). Each scan compares the sessions' files with the open instances, and
 * closes and opens what differs. Only for a session whose file names an
 * environment it makes a certificate authority, writes its certificate for the
 * session's tools, and reads the owner's environments and the secret store,
 * once a request needs them. A misused placeholder is logged and recorded
 * (misuse.ts).
 */

const SCAN_EVERY_MS = 1_000;
/** What all closes of a scan, or of the shutdown, get together. */
const CLOSE_MS = 2_000;

export interface EgressServerDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  /** Writes one line of the log, with its line end. */
  readonly write: (text: string) => void;
  /** The owner's environments and the secret store. */
  readonly sources: EgressSecretSources;
  /** `startEgressProxy`, unless a test passes its own. */
  readonly start?: (options: EgressProxyOptions) => Promise<EgressProxy>;
  readonly files?: EgressFileSystem;
  /** The names in a folder. */
  readonly list?: (dir: string) => Promise<string[]>;
  /** The time limits of the closes and of the last writes of the record of misuses, and the pause between its writes. Its timer must keep the process alive: a close that hangs may leave nothing else that does. */
  readonly after?: After;
  /** The usual certificate authorities: those of Node, unless a test passes its own. */
  readonly readAuthorities?: ReadAuthorities;
  /** `createEgressAuthority`, unless a test passes its own. */
  readonly makeAuthority?: typeof createEgressAuthority;
}

/** What is printed of an instance. Refusals and errors end when it starts to close, and the uses and misuses of secrets once it has closed or its time for that is over: a value may have gone out. */
interface Reporting {
  requests: boolean;
  secrets: boolean;
}

interface Instance extends EgressFileContent {
  readonly proxy: EgressProxy;
  readonly reporting: Reporting;
}

/** The certificate authority made for one content of a session's file. */
interface MadeAuthority {
  readonly content: EgressFileContent;
  readonly authority: EgressAuthority;
  /** Whether its certificate files are written. */
  written: boolean;
}

interface Session {
  /** The last read, and the stat of the handle it came from. */
  last?: { readonly stat: BigIntStats; readonly read: EgressFileRead } | undefined;
  instance?: Instance | undefined;
  /** The port it opened, kept while its file names it, also when opening it again failed. */
  owns?: number | undefined;
  /** Kept for later tries, such as while another program holds the port, until its certificate files go. */
  made?: MadeAuthority | undefined;
}

/** What a scan found for one session; `error` is one of the machine, which leaves the session as it is. */
type Found = EgressFileRead | { readonly kind: "error"; readonly code: string } | { readonly kind: "conflict"; readonly port: number };

const keepAliveAfter: After = (ms, fn) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

const unchanged = (a: BigIntStats, b: BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** Whether a session's certificate files stay: its file is good and names an environment, or could not be read this time. */
const keepsCertificates = (now: Found | undefined): boolean => now?.kind === "error" || (now?.kind === "ok" && now.secrets !== undefined);

export class EgressServer {
  readonly log: EgressLog;
  private readonly sessions = new Map<string, Session>();
  private readonly reader: SharedStoreReader;
  private readonly certificates: AuthorityFiles;
  /** For the whole process, so that its counts outlive an instance and its session's file. */
  private readonly misuses: MisuseRecorder;
  /** The certificate folders that could not be removed, each with the code last printed. */
  private readonly unremoved = new Map<string, string>();
  /** The code last printed for the folder of them all, while it cannot be listed. */
  private unlisted: string | undefined;
  private stopped = false;

  constructor(private readonly deps: EgressServerDeps) {
    this.log = new EgressLog(deps.clock, deps.write);
    this.misuses = new MisuseRecorder({ stateDir: deps.stateDir, clock: deps.clock, after: deps.after ?? keepAliveAfter, log: (text) => this.log.event(text) });
    this.reader = new SharedStoreReader(deps.sources.store, deps.clock);
    this.certificates = new AuthorityFiles(
      deps.stateDir,
      (code) => this.log.event(`the system's certificate authorities cannot be read, so the sessions' bundles go without them: ${code}`),
      deps.readAuthorities,
    );
  }

  /** Scans until `stop` resolves, then closes every instance. It never waits for a scan that is still running. */
  async run(stop: Promise<void>): Promise<void> {
    this.log.event("egress proxy started");
    void this.loop();
    await stop;
    await this.shutdown();
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.scan();
      } catch (error) {
        this.log.event(`a scan failed: ${errorCode(error)}`);
      }
      await this.deps.clock.sleep(SCAN_EVERY_MS);
    }
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.misuses.stop();
    await this.closeAll([...this.sessions.keys()]);
    await this.misuses.end();
    this.log.end();
  }

  /** Compares the files with the open instances once: all reads, then all closes, then the certificates that go, then all opens. */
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
      if (session.instance !== undefined && (now.kind !== "ok" || !sameEgressContent(now, session.instance))) toClose.push(name);
    }
    await this.closeAll(toClose);
    if (this.stopped) return;
    await this.cleanCertificates(found);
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
    const certificates = new Set(this.unremoved.keys());
    for (const [name, session] of this.sessions) {
      if (session.instance === undefined || (await this.stat(name)) !== "missing") continue;
      gone.push(name);
      if (session.instance.secrets !== undefined) certificates.add(name);
    }
    if (this.stopped) return;
    await this.closeAll(gone);
    if (this.stopped) return;
    for (const name of gone) {
      this.sessions.delete(name);
      this.log.forget(name);
    }
    for (const name of certificates) {
      if (this.stopped) return;
      // One left by an earlier try may have a file again.
      if ((await this.stat(name)) === "missing") await this.removeCertificates(name);
    }
  }

  /** Removes the certificate folder of every session that has no use for it now, also one of an earlier run. */
  private async cleanCertificates(found: ReadonlyMap<string, Found>): Promise<void> {
    for (const [name, now] of found) if (!keepsCertificates(now)) this.of(name).made = undefined;
    let names: string[];
    try {
      names = await this.certificates.list();
      this.unlisted = undefined;
    } catch (error) {
      const code = errorCode(error);
      if (this.unlisted !== code) this.log.event(`the certificate folders in egress-ca cannot be listed: ${code}`);
      this.unlisted = code;
      return;
    }
    for (const name of this.unremoved.keys()) if (!names.includes(name) || keepsCertificates(found.get(name))) this.unremoved.delete(name);
    for (const name of names) {
      if (this.stopped) return;
      if (!keepsCertificates(found.get(name))) await this.removeCertificates(name);
    }
  }

  /** Never rejects: a removal that fails is tried again at the next scan. */
  private async removeCertificates(name: string): Promise<void> {
    try {
      await this.certificates.remove(name);
      this.unremoved.delete(name);
    } catch (error) {
      const code = errorCode(error);
      if (this.unremoved.get(name) !== code) this.log.event(`the certificate folder cannot be removed: ${code}`, SAFE_NAME.test(name) ? name : undefined);
      this.unremoved.set(name, code);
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

  /** The session's authority, with its certificate files written. Rejects when either fails, and what was made is kept for the next try. */
  private async authorityFor(name: string, content: EgressFileContent, hosts: readonly string[]): Promise<EgressAuthority> {
    const session = this.of(name);
    if (session.made === undefined || !sameEgressContent(session.made.content, content)) {
      session.made = undefined;
      const authority = await (this.deps.makeAuthority ?? createEgressAuthority)({ hosts, clock: this.deps.clock });
      session.made = { content, authority, written: false };
    }
    const { made } = session;
    if (!made.written) {
      await this.certificates.write(name, made.authority.certificate);
      made.written = true;
    }
    return made.authority;
  }

  /** What an instance gets for its session's secrets; undefined when the file names no environment. */
  private async secretsOf(name: string, content: EgressFileContent, reporting: Reporting): Promise<EgressSecrets | undefined> {
    const part = content.secrets;
    if (part === undefined) return undefined;
    return {
      ...sessionSecrets(part, this.deps.sources.environments, this.reader),
      authority: await this.authorityFor(name, content, part.hosts),
      onUse: (use) => {
        if (reporting.secrets) this.log.use(name, use);
      },
      onMisuse: (misuse) => {
        if (!reporting.secrets) return;
        this.log.misuse(name, misuse);
        this.misuses.record(name, part.track, misuse);
      },
    };
  }

  private async open(name: string, content: EgressFileContent): Promise<void> {
    const { port, token, hosts } = content;
    const session = this.of(name);
    if (session.instance !== undefined) return this.log.fine(name);
    const reporting: Reporting = { requests: true, secrets: true };
    let secrets: EgressSecrets | undefined;
    try {
      secrets = await this.secretsOf(name, content, reporting);
    } catch (error) {
      if (!this.stopped) this.log.problem(`port ${port} stays closed: its certificate authority or files cannot be made: ${errorCode(error)}`, name);
      return;
    }
    if (this.stopped) return;
    let started = false;
    let proxy: EgressProxy;
    try {
      proxy = await (this.deps.start ?? startEgressProxy)({
        port,
        token,
        hosts,
        ...(secrets === undefined ? {} : { secrets }),
        onRefusal: (refusal) => {
          if (reporting.requests) this.log.refusal(name, refusal);
        },
        // Before the start settled, the code is that of the failed listen, which the rejection tells too.
        onError: (code) => {
          if (reporting.requests && started) this.log.error(name, code);
        },
      });
    } catch (error) {
      reporting.requests = reporting.secrets = false;
      if (!this.stopped) this.log.problem(`port ${port} failed to open: ${errorCode(error)}`, name);
      return;
    }
    started = true;
    if (this.stopped) {
      reporting.requests = reporting.secrets = false;
      await proxy.close().catch(() => {});
      return;
    }
    session.instance = { ...content, proxy, reporting };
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
      instance.reporting.requests = false;
      const closed = (async () => instance.proxy.close())().then(
        () => "closed",
        (error: unknown) => `failed to close: ${errorCode(error)}`,
      );
      closing.push(
        Promise.race([closed, late]).then((how) => {
          instance.reporting.secrets = false;
          this.log.event(`port ${instance.port} ${how === "late" ? `did not close within ${CLOSE_MS / 1_000} seconds` : how}`, name);
        }),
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
