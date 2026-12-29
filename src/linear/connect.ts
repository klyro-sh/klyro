import { isDeepStrictEqual } from "node:util";
import { repoAccessForRepo } from "../codehost/registry.js";
import type { PushAccess } from "../codehost/access.js";
import { type KlyroConfig, loadConfig } from "../config.js";
import type { Runner } from "../exec.js";
import { parseRepoName } from "../github/refs.js";
import type { KlyroPaths } from "../paths.js";
import { UUID } from "../patterns.js";
import { formatTicketRef, type TicketRef } from "../refs.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import type { ChangeSource, SettingsService } from "../settings.js";
import { safeText } from "../text.js";
import { RateLimitedError } from "../tracker/tracker.js";
import { linearSaveStops } from "../web/shared-linear-connect.js";
import { LinearHttpError, linearQuery, readPages } from "./client.js";
import { HOW_TO_SET, linearKey, type Mapping, mappingSchema } from "./config.js";
import { readWorkspaceTeam } from "./doctor.js";
import { operations } from "./operations.js";

export interface LinearConnectionDeps {
  readonly paths: Pick<KlyroPaths, "configDir" | "configFile">;
  readonly run: Runner;
  /** The registered tracks. */
  readonly tracks: () => Promise<readonly TicketRef[]>;
  readonly settings: Pick<SettingsService, "setProviders">;
  /** Lets tests reach a fake Linear. */
  readonly linearFetch?: typeof fetch | undefined;
}

/** A team as Linear's answer has it: other people's text, to be made safe before it is printed. */
export interface LinearTeam {
  readonly id: string;
  readonly prefix: string;
  readonly name: string;
}

export interface LinearTeams {
  /** The workspace's URL name. */
  readonly workspace: string;
  /** Sorted by prefix. */
  readonly teams: readonly LinearTeam[];
}

/** What every plan says about a save. */
interface Plan {
  /** The providers settings the plan was made from: a save refuses once they are others. */
  readonly providers: KlyroConfig["providers"];
  /** Whether a save would change a setting. */
  readonly changes: boolean;
  /** The registered Linear tracks a save stops; null when the tracks cannot be read. */
  readonly stops: readonly string[] | null;
}

export type DisconnectPlan = Plan;

/** A tested mapping to save. */
export interface ConnectPlan extends Plan {
  readonly mapping: Mapping;
  readonly teamName: string;
  /** Whether it takes the place of another mapping. */
  readonly replaces: boolean;
  /** Set when the repo was not checked. */
  readonly note?: string;
}

/** What a save left to say: the change counts, but its lines in settings.log are missing. */
export interface LinearConnectionChange {
  readonly warning?: string;
}

const UNCHANGED = "Nothing was changed.";

/**
 * Connects a Linear team and disconnects it, for the `klyro linear` commands
 * and the localhost page's routes under `/admin/linear-`: a plan first, which
 * changes nothing, then one save of both settings. No error repeats the team
 * as typed, or a repo that is no owner/repo, since either may be the API key.
 * The repo is named, in lower case, once the key and the team were found good.
 */
export class LinearConnection {
  constructor(private readonly deps: LinearConnectionDeps) {}

  /** The workspace and the teams the key can read. It needs no config. */
  async teams(): Promise<LinearTeams> {
    return this.readTeams(this.key());
  }

  /** Checks and tests a mapping of the team, named by its prefix or id, and the repo. */
  async prepare(team: string, repo: string): Promise<ConnectPlan> {
    const { providers } = (await loadConfig(this.deps.paths.configFile)).config;
    const repoName = readRepo(repo);
    const key = this.key();
    const { workspace, teams } = await this.readTeams(key);
    const found = findTeam(teams, team);
    const mapping = readMapping({ workspace, prefix: found.prefix, team: found.id, repo: repoName });
    const answer = await readWorkspaceTeam(key, mapping, this.deps.linearFetch).catch(refuseUnread);
    if (!answer.matches) throw new Refusal(`The team changed in Linear meanwhile. Run it again. ${UNCHANGED}`);
    const same = isDeepStrictEqual(providers.linear, mapping);
    const note = pushNote(await this.pushAccess(providers, repoName), repoName);
    return {
      providers,
      mapping,
      teamName: found.name,
      replaces: providers.linear !== null && !same,
      changes: providers.tracker !== "linear" || !same,
      stops: linearSaveStops(await this.tracks(), providers.linear, mapping),
      ...(note !== undefined ? { note } : {}),
    };
  }

  /** Saves the mapping and turns the tracker to Linear, both or neither. */
  connect({ mapping, providers }: ConnectPlan, by: ChangeSource): Promise<LinearConnectionChange> {
    return this.deps.settings.setProviders({ linear: mapping, tracker: "linear" }, providers, by);
  }

  async prepareDisconnect(): Promise<DisconnectPlan> {
    const { providers } = (await loadConfig(this.deps.paths.configFile)).config;
    return { providers, changes: providers.tracker !== "github", stops: linearSaveStops(await this.tracks(), providers.linear, null) };
  }

  /** Turns the tracker back to GitHub; the mapping and the key stay. */
  disconnect({ providers }: DisconnectPlan, by: ChangeSource): Promise<LinearConnectionChange> {
    return this.deps.settings.setProviders({ tracker: "github" }, providers, by);
  }

  private key(): string {
    let key: string | undefined;
    try {
      key = linearKey(this.deps.paths.configDir);
    } catch (error) {
      throw new Refusal(`${(error as Error).message}. ${UNCHANGED}`);
    }
    if (!key) throw new Refusal(`No Linear API key is set. Set it ${HOW_TO_SET}. ${UNCHANGED}`);
    return key;
  }

  private async readTeams(key: string): Promise<LinearTeams> {
    let workspace = "";
    const nodes = await readPages(async (after) => {
      const answer = await linearQuery(key, operations.teams, { after }, this.deps.linearFetch);
      workspace = answer.viewer.organization.urlKey;
      return answer.teams;
    }).catch(refuseUnread);
    const teams = nodes.map((node) => ({ id: node.id, prefix: node.key, name: node.name }));
    return { workspace, teams: teams.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0)) };
  }

  private async pushAccess(providers: KlyroConfig["providers"], repo: string): Promise<PushAccess> {
    try {
      return await repoAccessForRepo(providers, repo).pushAccess(this.deps.run, repo);
    } catch {
      return "unknown";
    }
  }

  private tracks(): Promise<readonly string[] | null> {
    return this.deps.tracks().then((refs) => refs.map(formatTicketRef), () => null);
  }
}

/** The repo in lower case. The parser's own error quotes what was typed, so it is not passed on. */
function readRepo(typed: string): string {
  try {
    return parseRepoName(typed);
  } catch {
    throw new InvalidRequest(`The repo must be given as owner/repo; what was typed is not repeated here. ${UNCHANGED}`);
  }
}

/** The team whose prefix, in any letter case, or id was typed. A UUID is read as an id only. */
function findTeam(teams: readonly LinearTeam[], typed: string): LinearTeam {
  const wanted = typed.toLowerCase();
  const found = teams.find(({ id, prefix }) => (UUID.test(typed) ? id : prefix).toLowerCase() === wanted);
  if (found !== undefined) return found;
  if (teams.length === 0) throw new InvalidRequest(`The key can read no team. Give it access to one in Linear, or set another key ${HOW_TO_SET}. ${UNCHANGED}`);
  const prefixes = teams.map(({ prefix }) => safeText(prefix)).join(", ");
  throw new InvalidRequest(`The key can read no team with the prefix or id given. Use one of the prefixes it can read: ${prefixes}. ${UNCHANGED}`);
}

/** The mapping of Linear's own answer. The repo and the id were read by the same rules before, so only the other two can be wrong. */
function readMapping(fields: Mapping): Mapping {
  const read = mappingSchema.safeParse(fields);
  if (read.success) return read.data;
  if (read.error.issues.some(({ path }) => path[0] === "workspace")) {
    throw new Refusal(`Klyro cannot use the workspace's URL name: it must hold only lowercase letters, digits and dashes, and not only digits. Change it in Linear's workspace settings. ${UNCHANGED}`);
  }
  throw new Refusal(`Klyro cannot use the team's prefix: it must start with a capital letter and hold only capital letters and digits. Change it in Linear's team settings. ${UNCHANGED}`);
}

/** Refuses a repo the owner cannot push to. The note for one that could not be checked, else undefined. */
function pushNote(access: PushAccess, repo: string): string | undefined {
  switch (access) {
    case "yes":
      return undefined;
    case "no":
      throw new Refusal(`Your sign-in to the code host may not push to ${repo}. Get write access to it, or name another repo. ${UNCHANGED}`);
    case "not-found":
      throw new Refusal(`The code host has no repo ${repo}, or your sign-in cannot see it. Check its name and your access. ${UNCHANGED}`);
    case "unknown":
      return `Klyro could not check that you may push to ${repo}. Run klyro doctor to check it.`;
  }
}

/** Ends a failed read of Linear. No error of `linearQuery` holds the key or the body of an answer. */
function refuseUnread(error: unknown): never {
  const { message } = error as Error;
  const says = error instanceof RateLimitedError || (error instanceof LinearHttpError && (error.status === 401 || error.status === 403));
  throw new Refusal(says ? `${message}. ${UNCHANGED}` : `${message}. Try again. ${UNCHANGED}`);
}
