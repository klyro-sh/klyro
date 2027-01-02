// What the Environments page says of a change, and the calls it makes. Every text of the server's goes through safeText, and those of a broker command through `visibleLine` or `Exact`. Without React.
import { commandText, safeText } from "../../../../src/text";
import { argsSay, type BindingRow, type ChallengeAnswer, type CommandFields, type CommandRow, commandSays, type EntryRow, type EnvironmentsView, PLACE_KINDS, PLACE_WORDS, type PlaceKind, saysOf, type SecretFields, type SignedChange, type SignedContent, type UnsignedChange } from "../../../../src/web/shared-environments";
import { api, ApiError } from "../../api";
import { dayOf } from "../../day";
import { canDigest } from "../../signed-config";
import { visibleLine } from "../../visible-text";

const PATH = "/api/environments";
const NOT_KLYRO = "the answer was not Klyro's";

/** What the owner asked for, with the environments as the page showed them then. */
export interface Asked {
  readonly change: SignedChange;
  readonly base: EnvironmentsView;
}
export type Challenge = ChallengeAnswer & { readonly options: unknown };

/** An answer of the reads and the changes; `api` gives {} for a success that is not Klyro's JSON. */
export function viewOf(answer: Partial<EnvironmentsView> | null): EnvironmentsView {
  if (typeof answer?.version !== "string" || !Array.isArray(answer.environments) || !Array.isArray(answer.bindings)) throw new Error(NOT_KLYRO);
  return answer as EnvironmentsView;
}

export const readEnvironments = async () => viewOf(await api(PATH));
export const signEnvironment = async (content: SignedContent, assertion: unknown) => viewOf(await api(`${PATH}/sign`, { content, assertion }));
export const changeEnvironment = async (change: UnsignedChange) => viewOf(await api(`${PATH}/change`, { change }));
export async function askChallenge(change: SignedChange, version: string): Promise<Challenge> {
  const answer = await api<Partial<Challenge> | null>(`${PATH}/challenge`, { change, version });
  const content = answer?.content;
  if (content?.kind !== change.kind || answer?.options === undefined) throw new Error(NOT_KLYRO);
  if (change.kind === "command" && (content.kind !== "command" || content.environment !== change.environment || content.command !== change.command)) throw new Error(NOT_KLYRO);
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

/** Whether the page can store a value: it can sign one, and knows the names that have one, so that none is replaced unseen. */
export const canStore = (view: EnvironmentsView): boolean => canSign(view) && canDigest() && view.stored !== undefined;

/** The environments in which an entry or a broker command uses a secret, whether it counts or not. */
export const environmentsWith = ({ environments }: EnvironmentsView, secret: string): string[] =>
  environments.filter(({ secrets, commands }) => secrets.some((entry) => entry.secret === secret) || commands.some(({ variables }) => variables.some((v) => v.secret === secret))).map(({ name }) => name);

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

export const isPlaceKind = (kind: string): kind is PlaceKind => (PLACE_KINDS as readonly string[]).includes(kind);
/** What a worker gives for a place of this kind. The file may hold any kind. */
export const placeWords = (kind: string): string => (isPlaceKind(kind) ? PLACE_WORDS[kind] : safeText(kind));

type Row = EntryRow | CommandRow | BindingRow;
const isEntry = (row: Row): row is EntryRow => "secret" in row;
const isCommand = (row: Row): row is CommandRow => "command" in row;

/** The entry, the broker command or the binding that `content` is about, as `view` shows it. */
function standsIn(view: EnvironmentsView, content: SignedContent): Row | undefined {
  if (content.kind === "secret" || content.kind === "command") {
    const environment = view.environments.find(({ name }) => name === content.environment);
    return content.kind === "secret" ? environment?.secrets.find(({ secret }) => secret === content.secret) : environment?.commands.find(({ command }) => command === content.command);
  }
  return view.bindings.find(({ kind, target }) => kind === content.target && target === content.name);
}

/** What a row or a content says, but for its time and whether it counts. */
function said(what: Row | SignedContent): string {
  if ("command" in what) return commandSays(what);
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
  if (content.kind === "command") {
    const [command, environment] = [visibleLine(content.command), safeText(content.environment)];
    return before === undefined ? `Add the broker command ${command} to ${environment}` : again ? `Sign again: the broker command ${command} in ${environment}` : `Change the broker command ${command} in ${environment}`;
  }
  if (content.kind === "unbind") return safeText(`Remove the binding of ${content.name}`);
  const target = `${content.target} ${content.name}`;
  return safeText(before === undefined ? `Bind ${target} to ${content.environment}` : again ? `Sign again: the binding of ${target}` : `Change the binding of ${target}`);
}

export const environmentText = (environment: string | null): string => (environment === null ? "none on purpose" : safeText(environment));

/** An item of what is signed, or one that goes away. `added` marks one that what stands now does not have. */
export interface Marked<T> {
  readonly item: T;
  readonly change?: "added" | "removed";
}
type Args = CommandFields["args"];
export type CommandVariable = CommandFields["variables"][number];
/** One field of what is signed; `was` is there only when it changes. The parts of a broker command are raw: `Exact` and its like show them. */
export type SignedField = { readonly label: string } & (
  | { readonly now: string; readonly was?: string }
  | { readonly hosts: readonly Marked<string>[] }
  | { readonly program: string; readonly was?: string }
  | { readonly args: Args; readonly was?: Args }
  | { readonly variables: readonly Marked<CommandVariable>[] }
);

/** Every field of what is signed, in words and in the order the dialog shows them. */
export function signedFields({ content, before }: Challenge): SignedField[] {
  const field = (label: string, now: string, was?: string): SignedField => ({ label, now, ...(was !== undefined && was !== now ? { was } : {}) });
  const time = field("Time", safeText(content.at), before !== undefined && (isEntry(before) || isCommand(before)) ? safeText(before.at) : undefined);
  if (content.kind === "secret") {
    const old = before !== undefined && isEntry(before) ? before : undefined;
    const pick = (label: string, text: (of: SecretFields) => string) => field(label, text(content), old && text(old));
    return [
      field("Environment", safeText(content.environment)),
      field("Secret", safeText(content.secret)),
      { label: "Hosts", hosts: marked(content.hosts, old?.hosts, (host) => host) },
      pick("Any subdomain", ({ wildcard }) => (wildcard ? "allowed, for the hosts that start with *." : "no")),
      pick("Header", ({ header }) => safeText(header)),
      pick("Prefix", ({ prefix }) => (prefix === "" ? "none" : safeText(prefix))),
      pick("Variable", ({ variable }) => safeText(variable)),
      time,
    ];
  }
  if (content.kind === "command") {
    const old = before !== undefined && isCommand(before) ? before : undefined;
    return [
      field("Environment", safeText(content.environment)),
      field("Broker command", visibleLine(content.command)),
      { label: "Program", program: content.program, ...(old !== undefined && old.program !== content.program ? { was: old.program } : {}) },
      { label: "Arguments", args: content.args, ...(old !== undefined && argsSay(old.args) !== argsSay(content.args) ? { was: old.args } : {}) },
      { label: "Variables", variables: marked(content.variables, old?.variables, ({ variable, secret }) => JSON.stringify([variable, secret])) },
      time,
    ];
  }
  const target = field(content.target === "track" ? "Track" : "Repo", safeText(content.name));
  if (content.kind === "unbind") return [target, field("Bound now to", environmentText(content.environment)), time];
  return [target, field("Environment", safeText(content.environment), before !== undefined && !isEntry(before) && !isCommand(before) ? environmentText(before.environment) : undefined), time];
}

/** The items of what is signed, then those that go away. Two items are the same when `key` gives the same text. */
function marked<T>(items: readonly T[], old: readonly T[] | undefined, key: (item: T) => string): Marked<T>[] {
  const [now, before] = [new Set(items.map(key)), new Set(old?.map(key))];
  return [
    ...items.map((item) => ({ item, ...(old !== undefined && !before.has(key(item)) ? { change: "added" as const } : {}) })),
    ...(old ?? []).filter((item) => !now.has(key(item))).map((item) => ({ item, change: "removed" as const })),
  ];
}

/** The `klyro env` command that makes the same change. */
export function changeCommand(change: UnsignedChange): string {
  switch (change.kind) {
    case "create":
      return commandText(["klyro", "env", "create", change.environment]);
    case "remove-secret":
      return commandText(["klyro", "env", "rm", change.environment, change.secret]);
    case "remove-command":
      return commandText(["klyro", "env", "rm", change.environment, "--command", change.command]);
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
export function changeText(change: UnsignedChange): ChangeText {
  const say = (title: string, text: string, runLabel: string): ChangeText => ({ title: safeText(title), text: safeText(text), runLabel });
  switch (change.kind) {
    case "create":
      return say("New environment", "It starts empty and gives nobody anything yet: you add its secrets and bind it afterwards, each with your passkey.", "Create");
    case "remove-secret":
      return say(`Remove ${change.secret} from ${change.environment}?`, `Workers that get ${change.environment} lose ${change.secret}. Its value stays in the secret store. To add it again, you sign it again.`, "Remove");
    case "remove-command": {
      const command = visibleLine(change.command);
      return say(
        `Remove the broker command ${command} from ${change.environment}?`,
        `Workers that get ${change.environment} can no longer run ${command}. The values of its secrets stay in the secret store. To add it again, you sign it again.`,
        "Remove",
      );
    }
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
