// What the Environments page says of a change, and the calls it makes. Every text of the server's goes through safeText. Without React.
import { commandText, safeText } from "../../../../src/text";
import { type BindingRow, type ChallengeAnswer, type EntryRow, type EnvironmentsView, saysOf, type SecretFields, type SignedChange, type SignedContent, type UnsignedChange } from "../../../../src/web/shared-environments";
import { api, ApiError } from "../../api";
import { dayOf } from "../../day";

const PATH = "/api/environments";
const NOT_KLYRO = "the answer was not Klyro's";

/** What the owner asked for, with the environments as the page showed them then. */
export interface Asked {
  readonly change: SignedChange;
  readonly base: EnvironmentsView;
}
/** What this page asks the owner to sign: all but a broker command, which klyro-sh/klyro#1057 adds. */
type PageContent = Exclude<SignedContent, { readonly kind: "command" }>;
export type Challenge = Omit<ChallengeAnswer, "content" | "before"> & { readonly options: unknown; readonly content: PageContent; readonly before?: EntryRow | BindingRow };
/** The changes without a signature that this page makes. */
export type PageChange = Exclude<UnsignedChange, { readonly kind: "remove-command" }>;

/** An answer of the reads and the changes; `api` gives {} for a success that is not Klyro's JSON. */
function viewOf(answer: Partial<EnvironmentsView> | null): EnvironmentsView {
  if (typeof answer?.version !== "string" || !Array.isArray(answer.environments) || !Array.isArray(answer.bindings)) throw new Error(NOT_KLYRO);
  return answer as EnvironmentsView;
}

export const readEnvironments = async () => viewOf(await api(PATH));
export const signEnvironment = async (content: SignedContent, assertion: unknown) => viewOf(await api(`${PATH}/sign`, { content, assertion }));
export const changeEnvironment = async (change: PageChange) => viewOf(await api(`${PATH}/change`, { change }));
export async function askChallenge(change: SignedChange, version: string): Promise<Challenge> {
  const answer = await api<Partial<Challenge> | null>(`${PATH}/challenge`, { change, version });
  if (answer?.content?.kind !== change.kind || answer.options === undefined) throw new Error(NOT_KLYRO);
  return answer as Challenge;
}

export const messageOf = (error: unknown): string => safeText(error instanceof Error ? error.message : String(error));
/** Whether the server refused, so that nothing was written. A lost answer or a server error may have come after the write. */
export const isRefusal = (error: unknown): error is ApiError => error instanceof ApiError && error.status < 500;
/** After a change with no clear answer. `readAgain` says whether the page could read the environments since. */
export const unclear = (error: unknown, readAgain: boolean): string =>
  `It is not clear whether the change was made (${messageOf(error)}). ${readAgain ? "The page has read the environments again: look there." : "The page could not read the environments again, so what it shows may be old: reload it before you decide."}`;

/** For a field that takes a name or a code: the browser neither completes, capitalizes nor corrects it. */
export const PLAIN = { autoComplete: "off", autoCapitalize: "none", spellCheck: false } as const;

/** Whether the page can ask for a signature: the Mac has a passkey that can be read. */
export const canSign = ({ passkey }: EnvironmentsView): boolean => passkey === "registered";

/** The variable the form proposes for a secret's name. */
export function variableOf(secret: string): string {
  if (secret === "") return "";
  const name = secret.toUpperCase().replaceAll("-", "_");
  return /-(?:key|token)$/.test(secret) ? name : `${name}_API_KEY`;
}

/** How the value is sent, with dots in its place. */
export const sentAs = ({ header, prefix }: Pick<SecretFields, "header" | "prefix">): string => safeText(`${header}: ${prefix === "" ? "" : `${prefix} `}…`);

/** When an entry was signed. The file may hold any text there. */
export const signedOn = (at: string, now: Date): string => (Number.isNaN(Date.parse(at)) ? `Signed at “${safeText(at)}”, which is no time` : `Signed ${dayOf(at, now)}`);

const isEntry = (row: EntryRow | BindingRow): row is EntryRow => "secret" in row;

/** The entry or the binding that `content` is about, as `view` shows it. */
function standsIn(view: EnvironmentsView, content: PageContent): EntryRow | BindingRow | undefined {
  if (content.kind === "secret") return view.environments.find(({ name }) => name === content.environment)?.secrets.find(({ secret }) => secret === content.secret);
  return view.bindings.find(({ kind, target }) => kind === content.target && target === content.name);
}

/** What a row or a content says, but for its time and whether it counts. */
function said(what: EntryRow | BindingRow | PageContent): string {
  if ("secret" in what) return saysOf(what);
  return JSON.stringify(what.environment);
}

/** What changed under the owner between the environments they saw and the challenge they look at now. */
export function sinceOpened({ base }: Asked, { content, before }: Challenge): string | undefined {
  if (content.kind === "unbind") return undefined;
  const was = standsIn(base, content);
  if (was !== undefined && before === undefined) return "This was removed since you opened the form. Signing adds it again.";
  if (was === undefined && before !== undefined) return "This was added since you opened the form. Signing replaces it.";
  if (was !== undefined && before !== undefined && said(was) !== said(before)) return "This was changed since you opened the form. Compare it below before you sign.";
  return undefined;
}

export function signTitle({ content, before }: Challenge): string {
  const again = before !== undefined && said(before) === said(content);
  if (content.kind === "secret") {
    const { secret, environment } = content;
    return safeText(before === undefined ? `Add ${secret} to ${environment}` : again ? `Sign again: ${secret} in ${environment}` : `Change ${secret} in ${environment}`);
  }
  if (content.kind === "unbind") return safeText(`Remove the binding of ${content.name}`);
  const target = `${content.target} ${content.name}`;
  return safeText(before === undefined ? `Bind ${target} to ${content.environment}` : again ? `Sign again: the binding of ${target}` : `Change the binding of ${target}`);
}

export const environmentText = (environment: string | null): string => (environment === null ? "none on purpose" : safeText(environment));

/** A host of what is signed, or one that goes away. `added` marks one that what stands now does not have. */
export interface SignedHost {
  readonly host: string;
  readonly change?: "added" | "removed";
}
/** One field of what is signed; `was` is there only when it changes. */
export type SignedField = { readonly label: string; readonly now: string; readonly was?: string } | { readonly label: string; readonly hosts: readonly SignedHost[] };

/** Every field of what is signed, in words and in the order the dialog shows them. */
export function signedFields({ content, before }: Challenge): SignedField[] {
  const field = (label: string, now: string, was?: string): SignedField => ({ label, now, ...(was !== undefined && was !== now ? { was } : {}) });
  const time = field("Time", safeText(content.at), before !== undefined && isEntry(before) ? safeText(before.at) : undefined);
  if (content.kind === "secret") {
    const old = before !== undefined && isEntry(before) ? before : undefined;
    const pick = (label: string, text: (of: SecretFields) => string) => field(label, text(content), old && text(old));
    return [
      field("Environment", safeText(content.environment)),
      field("Secret", safeText(content.secret)),
      { label: "Hosts", hosts: signedHosts(content.hosts, old?.hosts) },
      pick("Any subdomain", ({ wildcard }) => (wildcard ? "allowed, for the hosts that start with *." : "no")),
      pick("Header", ({ header }) => safeText(header)),
      pick("Prefix", ({ prefix }) => (prefix === "" ? "none" : safeText(prefix))),
      pick("Variable", ({ variable }) => safeText(variable)),
      time,
    ];
  }
  const target = field(content.target === "track" ? "Track" : "Repo", safeText(content.name));
  if (content.kind === "unbind") return [target, field("Bound now to", environmentText(content.environment)), time];
  return [target, field("Environment", safeText(content.environment), before !== undefined && !isEntry(before) ? environmentText(before.environment) : undefined), time];
}

function signedHosts(hosts: readonly string[], old: readonly string[] | undefined): SignedHost[] {
  return [
    ...hosts.map((host) => ({ host: safeText(host), ...(old !== undefined && !old.includes(host) ? { change: "added" as const } : {}) })),
    ...(old ?? []).filter((host) => !hosts.includes(host)).map((host) => ({ host: safeText(host), change: "removed" as const })),
  ];
}

/** The `klyro env` command that makes the same change. */
export function changeCommand(change: PageChange): string {
  switch (change.kind) {
    case "create":
      return commandText(["klyro", "env", "create", change.environment]);
    case "remove-secret":
      return commandText(["klyro", "env", "rm", change.environment, change.secret]);
    case "remove-environment":
      return commandText(["klyro", "env", "rm", change.environment]);
    case "bind-none":
      return commandText(["klyro", "env", "bind", change.track, "--none"]);
    case "unbind":
      return commandText(["klyro", "env", "unbind", change.name]);
  }
}

export interface ChangeText {
  readonly title: string;
  /** What workers lose. */
  readonly text: string;
  readonly runLabel: string;
}

/** What the dialog of a change that needs no signature says. */
export function changeText(change: PageChange): ChangeText {
  const say = (title: string, text: string, runLabel: string): ChangeText => ({ title: safeText(title), text: safeText(text), runLabel });
  switch (change.kind) {
    case "create":
      return say("New environment", "It starts empty and gives nobody anything yet: you add its secrets and bind it afterwards, each with your passkey.", "Create");
    case "remove-secret":
      return say(`Remove ${change.secret} from ${change.environment}?`, `Workers that get ${change.environment} lose ${change.secret}. Its value stays in the secret store. To add it again, you sign it again.`, "Remove");
    case "remove-environment":
      return say(
        `Remove the environment ${change.environment}?`,
        "Workers lose every secret in it, and its broker commands are removed too. The values stay in the secret store. Klyro refuses while a track or a repo is bound to it: remove those bindings first.",
        "Remove",
      );
    case "bind-none":
      return say(`Give ${change.track} no environment?`, "The track's workers get no secrets, not even those of their repo's environment. To bind it again, you sign it again.", "No environment");
    case "unbind":
      return change.target === "repo"
        ? say(`Remove the binding of ${change.name}?`, "Workers on this repo's tickets lose the environment's secrets, unless their track has a binding of its own.", "Remove")
        : say(`Remove the binding of ${change.name}?`, "The track's workers lose the environment's secrets. No repo has an environment they could get in its place.", "Remove");
  }
}
