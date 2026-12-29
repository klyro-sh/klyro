// What the environment routes take and answer, for the server (src/environments/service.ts) and the web app. It imports nothing.

/** What an entry says when the owner names no other header or prefix. */
export const DEFAULT_HEADER = "Authorization";
export const DEFAULT_PREFIX = "Bearer";

/** Whether a host of an entry stands for any subdomain, which its `wildcard` must allow. */
export const isWildcard = (host: string): boolean => host.startsWith("*.");

/** What a worker may give for a place of a broker command. src/environments/model.ts has the pattern of each. */
export const PLACE_KINDS = ["number", "word", "date", "uuid"] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];
/** What a worker gives for a place of each kind: the owner signs with these words in view, and the server's rules (`PLACES` in src/environments/model.ts) say them too. */
export const PLACE_WORDS: Readonly<Record<PlaceKind, string>> = {
  number: "a number of 1 to 18 digits",
  word: "a word of 1 to 64 letters, digits and underscores that starts with a letter",
  date: "a date such as 2028-02-29",
  uuid: "a UUID",
};

/** Whether something stands: one of the two is there. */
export interface Standing {
  readonly counts?: true;
  /** Why it does not count. */
  readonly why?: string;
}

/** What an entry says of its secret. */
export interface SecretFields {
  readonly secret: string;
  readonly hosts: readonly string[];
  readonly wildcard: boolean;
  readonly header: string;
  readonly prefix: string;
  readonly variable: string;
}

/** What a broker command says: a program, its arguments in order (a text, or a place the worker fills in with the fixed text before it), and which secret goes into which variable. */
export interface CommandFields {
  readonly command: string;
  readonly program: string;
  readonly args: readonly (string | { readonly prefix: string; readonly kind: string })[];
  readonly variables: readonly { readonly variable: string; readonly secret: string }[];
}

/** Everything an entry says of its secret, as one text: two entries for a secret say the same when these are equal. */
export const saysOf = ({ hosts, wildcard, header, prefix, variable }: SecretFields): string => JSON.stringify([hosts, wildcard, header, prefix, variable]);

/** A command's arguments in order, as one text: two lists are the same when these are equal. */
export const argsSay = (args: CommandFields["args"]): string => JSON.stringify(args.map((arg) => (typeof arg === "string" ? arg : [arg.prefix, arg.kind])));

/** Everything a broker command says but its name, as one text: two commands say the same when these are equal. */
export const commandSays = ({ program, args, variables }: Omit<CommandFields, "command">): string => JSON.stringify([program, argsSay(args), variables.map(({ variable, secret }) => [variable, secret])]);

/** An entry with the time it was signed at. */
export type EntryRow = SecretFields & { readonly at: string } & Standing;
export type CommandRow = CommandFields & { readonly at: string } & Standing;
/** `environment` is null for none on purpose. */
export type BindingRow = { readonly kind: "track" | "repo"; readonly target: string; readonly environment: string | null } & Standing;

export interface EnvironmentsView {
  /** The version of the environments file, which a challenge must name. */
  readonly version: string;
  /** The Mac's passkey. */
  readonly passkey: "registered" | "missing" | "unreadable";
  readonly environments: readonly { readonly name: string; readonly secrets: readonly EntryRow[]; readonly commands: readonly CommandRow[] }[];
  readonly bindings: readonly BindingRow[];
  /** The names the secret store has; absent when it cannot be listed. */
  readonly stored?: readonly string[];
}

type Secret = { readonly kind: "secret"; readonly environment: string } & SecretFields;
type Command = { readonly kind: "command"; readonly environment: string } & CommandFields;
type Bind = { readonly kind: "bind"; readonly target: BindingRow["kind"]; readonly name: string; readonly environment: string };
type UnbindTrack = { readonly kind: "unbind"; readonly target: "track"; readonly name: string };

/** A change the owner signs, as the page sends it. */
export type SignedChange = Secret | Command | Bind | UnbindTrack;

/** Exactly what the owner signs, in the form it is stored in. */
export type SignedContent = (Secret | Command | Bind | (UnbindTrack & { readonly environment: string | null })) & { readonly at: string };

/** A change that needs no signature: it takes access away, or gives none. */
export type UnsignedChange =
  | { readonly kind: "create"; readonly environment: string }
  | { readonly kind: "remove-secret"; readonly environment: string; readonly secret: string }
  | { readonly kind: "remove-command"; readonly environment: string; readonly command: string }
  | { readonly kind: "remove-environment"; readonly environment: string }
  | { readonly kind: "bind-none"; readonly track: string }
  | { readonly kind: "unbind"; readonly target: BindingRow["kind"]; readonly name: string };

/** What a challenge answers beside the passkey's `options`. */
export interface ChallengeAnswer {
  readonly content: SignedContent;
  /** The entry, the broker command or the binding that stands now. */
  readonly before?: EntryRow | CommandRow | BindingRow;
  /** For the removal of a track's binding: each bound repo, whose environment the track's workers could then get. */
  readonly repos?: readonly { readonly repo: string; readonly environment: string }[];
}
