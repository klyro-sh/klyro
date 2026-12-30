import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import { isNotFound, PRIVATE_DIR_MODE, writeFileAtomic } from "../fsutil.js";
import { openProblem, readText } from "./bounded-read.js";
import { errorCode } from "./serve-log.js";

/**
 * The certificate files of the sessions that have an authority of the egress
 * proxy (SPEC.md "Injection"), in `egress-ca/<session>/` of the state folder,
 * since a sandboxed command cannot read `sessions/`. They hold certificates
 * alone; the authority's private key is in no file. No link in the place of
 * either folder is followed.
 */

/** The authority's certificate alone. */
const CA_FILE = "ca.pem";
/** The usual authorities and then the session's, for a tool that takes one file in place of its own. */
const BUNDLE_FILE = "bundle.pem";

/** Gives the usual authorities as PEM: Node's own, or those of the system. */
export type ReadAuthorities = (kind: "default" | "system") => readonly string[];

/** The folder of all sessions' certificate files. */
export const authorityRoot = (stateDir: string): string => join(stateDir, "egress-ca");

const sessionFolder = (stateDir: string, session: string): string => join(authorityRoot(stateDir), session);

/** The file with the usual authorities and the session's, which a session's tools are told to trust (src/runtimes/claude-code/shell.ts). */
export const bundleFile = (stateDir: string, session: string): string => join(sessionFolder(stateDir, session), BUNDLE_FILE);

const CERTIFICATE = /-----BEGIN CERTIFICATE-----([^-]*)-----END CERTIFICATE-----/g;

/** The certificates in these texts, each once by its DER bytes, and nothing else of the texts. */
function eachOnce(texts: readonly string[]): string[] {
  const byBytes = new Map<string, string>();
  for (const [pem, body] of texts.flatMap((text) => [...text.matchAll(CERTIFICATE)])) {
    const bytes = Buffer.from(body!, "base64").toString("base64");
    if (!byBytes.has(bytes)) byBytes.set(bytes, pem);
  }
  return [...byBytes.values()];
}

const notAFolder = (): Error => Object.assign(new Error("something else is in the place of a folder of certificate files"), { code: "ENOTDIR" });

/** Whether the folder is there; throws when something else, a link too, is in its place. */
async function isFolder(dir: string): Promise<boolean> {
  try {
    if ((await lstat(dir)).isDirectory()) return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
  throw notAFolder();
}

/** A folder as it was when it was made or found, so that a later look tells whether something else took its place. */
interface Folder {
  readonly dir: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

async function makeFolder(dir: string): Promise<Folder> {
  if (!(await isFolder(dir))) {
    await mkdir(dir, { mode: PRIVATE_DIR_MODE }).catch(async (error: unknown) => {
      // Another session's write made the folder of them all at the same moment.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await isFolder(dir))) throw error;
    });
  }
  // On the open folder, never by its path, which could lead elsewhere by now.
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.chmod(PRIVATE_DIR_MODE);
    const { dev, ino } = await handle.stat({ bigint: true });
    return { dir, dev, ino };
  } finally {
    await handle.close();
  }
}

/** Throws when something else took the place of one of the folders. Node cannot write relative to an open folder, so this is asked around each write. */
async function mustStand(folders: readonly Folder[]): Promise<void> {
  for (const { dir, dev, ino } of folders) {
    const now = await lstat(dir, { bigint: true });
    if (now.dev !== dev || now.ino !== ino) throw notAFolder();
  }
}

/** Far more than one certificate needs. */
const MAX_CERTIFICATE_BYTES = 64 * 1024;

/** The text of a session's `ca.pem`, or what stands in the way of it. */
export type CertificateRead = { readonly kind: "text"; readonly text: string } | { readonly kind: "missing" | "not readable" };

/**
 * Reads a session's certificate for doctor (src/doctor-store.ts) and follows
 * no link. An error of the machine, such as too many open files, is thrown.
 */
export async function readCertificate(stateDir: string, session: string): Promise<CertificateRead> {
  const dir = sessionFolder(stateDir, session);
  try {
    if (!(await isFolder(authorityRoot(stateDir))) || !(await isFolder(dir))) return { kind: "missing" };
    const handle = await open(join(dir, CA_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      const text = info.isFile() && info.size <= MAX_CERTIFICATE_BYTES ? await readText(handle, MAX_CERTIFICATE_BYTES) : undefined;
      return text === undefined ? { kind: "not readable" } : { kind: "text", text };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isNotFound(error)) return { kind: "missing" };
    if (openProblem(error) !== undefined) return { kind: "not readable" };
    throw error;
  }
}

export class AuthorityFiles {
  /** Read once per process, when the first session needs them. */
  private usual: readonly string[] | undefined;

  constructor(
    private readonly stateDir: string,
    /** Told once when the system's authorities cannot be read, with the error's code. */
    private readonly systemFailed: (code: string) => void,
    private readonly read: ReadAuthorities = getCACertificates,
  ) {}

  private get root(): string {
    return authorityRoot(this.stateDir);
  }

  /** Writes a session's two files, in the place of those of an earlier authority. */
  async write(session: string, certificate: string): Promise<void> {
    const bundle = eachOnce([...this.usualOnes(), certificate]);
    const dir = sessionFolder(this.stateDir, session);
    const folders = [await makeFolder(this.root), await makeFolder(dir)];
    const files = [
      [join(dir, CA_FILE), `${certificate.trimEnd()}\n`],
      [bundleFile(this.stateDir, session), `${bundle.join("\n")}\n`],
    ] as const;
    for (const [file, text] of files) {
      await mustStand(folders);
      await writeFileAtomic(file, text);
    }
    await mustStand(folders);
  }

  /** The names in the folder; none when there is no folder. */
  async list(): Promise<string[]> {
    return (await isFolder(this.root)) ? readdir(this.root) : [];
  }

  /** Removes one name of the folder with all it holds; a link goes itself, never what it leads to. */
  async remove(name: string): Promise<void> {
    if (await isFolder(this.root)) await rm(join(this.root, name), { recursive: true, force: true });
  }

  private usualOnes(): readonly string[] {
    if (this.usual !== undefined) return this.usual;
    const own = this.read("default");
    let system: readonly string[] = [];
    try {
      system = this.read("system");
    } catch (error) {
      this.systemFailed(errorCode(error));
    }
    this.usual = eachOnce([...own, ...system]);
    return this.usual;
  }
}
