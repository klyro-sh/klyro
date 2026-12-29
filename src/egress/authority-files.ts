import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import { isNotFound, PRIVATE_DIR_MODE, writeFileAtomic } from "../fsutil.js";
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

async function makeFolder(dir: string): Promise<void> {
  if (!(await isFolder(dir))) {
    await mkdir(dir, { mode: PRIVATE_DIR_MODE }).catch(async (error: unknown) => {
      // Another session's write made the folder of them all at the same moment.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await isFolder(dir))) throw error;
    });
  }
  await chmod(dir, PRIVATE_DIR_MODE);
}

export class AuthorityFiles {
  private readonly root: string;
  /** Read once per process, when the first session needs them. */
  private usual: readonly string[] | undefined;

  constructor(
    stateDir: string,
    /** Told once when the system's authorities cannot be read, with the error's code. */
    private readonly systemFailed: (code: string) => void,
    private readonly read: ReadAuthorities = getCACertificates,
  ) {
    this.root = authorityRoot(stateDir);
  }

  /** Writes a session's two files, in the place of those of an earlier authority. */
  async write(session: string, certificate: string): Promise<void> {
    const bundle = eachOnce([...this.usualOnes(), certificate]);
    await makeFolder(this.root);
    const dir = join(this.root, session);
    await makeFolder(dir);
    await writeFileAtomic(join(dir, CA_FILE), `${certificate.trimEnd()}\n`);
    await writeFileAtomic(join(dir, BUNDLE_FILE), `${bundle.join("\n")}\n`);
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
