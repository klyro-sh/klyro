import { parseRepo } from "../github/refs.js";
import { type DefaultSbom, defaultSbomList, type DefaultSbomRow, loadDefaultSbom } from "../quality/sbom-default.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { HttpError } from "./api.js";
import { SBOM_FORMATS, type SbomsView } from "./shared-admin.js";

const UNREAD = "The SBOM could not be read; Klyro's log has the reason";

export interface SbomSources {
  readonly stateDir: string;
  /** Klyro's own log, for why a file could not be read: the reason names a path of this machine, so no answer has it. */
  readonly report: (line: string) => void;
}

/** The SBOMs tab's two answers: the newest SBOM of each repo's default branch, and one document of it. It makes none. */
export class SbomPages {
  readonly #sources: SbomSources;
  readonly #list: () => Promise<DefaultSbomRow[]>;
  /** The records being read, by repo and commit: a record can be 64 MB, so requests that come together share one, and none is kept. */
  readonly #reading = new Map<string, Promise<DefaultSbom | undefined>>();

  constructor(sources: SbomSources) {
    this.#sources = sources;
    this.#list = defaultSbomList(sources.stateDir, sources.report);
  }

  async list(): Promise<SbomsView> {
    try {
      return { repos: await this.#list() };
    } catch (error) {
      this.#sources.report(`The SBOMs could not be listed: ${(error as Error).message}`);
      throw new HttpError(500, "The SBOMs could not be read; Klyro's log has the reason");
    }
  }

  /** The document a query names, as it is stored. */
  async document(query: URLSearchParams): Promise<Record<string, unknown>> {
    const { repo, commit, lockfile, format } = documentQuery(query);
    const sbom = await this.#read(repo, commit);
    if (sbom === undefined) throw new HttpError(404, "Klyro has no SBOM of this repo's default branch");
    if (sbom.record.commit !== commit) throw new Refusal("Klyro made a newer SBOM meanwhile; reload the list");
    const entry = sbom.record.lockfiles[lockfile];
    if (entry === undefined || !("packages" in entry)) throw new HttpError(404, "this SBOM has no document of that lockfile");
    return entry[format];
  }

  #read(repo: string, commit: string): Promise<DefaultSbom | undefined> {
    const key = `${repo.toLowerCase()} ${commit}`;
    let reading = this.#reading.get(key);
    if (reading === undefined) {
      reading = loadDefaultSbom(this.#sources.stateDir, repo)
        .catch((error: unknown) => {
          this.#sources.report(`The SBOM of ${repo} could not be read: ${(error as Error).message}`);
          throw new HttpError(500, UNREAD);
        })
        .finally(() => this.#reading.delete(key));
      this.#reading.set(key, reading);
    }
    return reading;
  }
}

/** The parts of the query, each checked here: the server refuses no missing one. */
function documentQuery(query: URLSearchParams) {
  const [commit, lockfile, format] = [query.get("commit") ?? "", query.get("lockfile") ?? "", query.get("format")];
  const repo = repoOf(query.get("repo") ?? "");
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new InvalidRequest("commit must be a commit's full sha");
  if (!/^\d+$/.test(lockfile)) throw new InvalidRequest("lockfile must be the lockfile's place in the list, a whole number from 0");
  const known = SBOM_FORMATS.find((f) => f === format);
  if (known === undefined) throw new InvalidRequest(`format must be one of ${SBOM_FORMATS.join(", ")}`);
  return { repo, commit, lockfile: Number(lockfile), format: known };
}

/** The repo as `owner/repo`: it goes into a path, so nothing else gets past here. */
function repoOf(text: string): string {
  try {
    const { owner, repo } = parseRepo(text);
    return `${owner}/${repo}`;
  } catch (error) {
    throw new InvalidRequest((error as Error).message);
  }
}
