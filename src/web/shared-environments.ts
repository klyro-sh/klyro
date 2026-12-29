// What the environment routes take and answer, for the server (src/environments/service.ts) and the web app. It imports nothing.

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

/** An entry with the time it was signed at. */
export type EntryRow = SecretFields & { readonly at: string } & Standing;
/** `environment` is null for none on purpose. */
export type BindingRow = { readonly kind: "track" | "repo"; readonly target: string; readonly environment: string | null } & Standing;

export interface EnvironmentsView {
  /** The version of the environments file, which a challenge must name. */
  readonly version: string;
  /** The Mac's passkey. */
  readonly passkey: "registered" | "missing" | "unreadable";
  readonly environments: readonly { readonly name: string; readonly secrets: readonly EntryRow[] }[];
  readonly bindings: readonly BindingRow[];
  /** The names the secret store has; absent when it cannot be listed. */
  readonly stored?: readonly string[];
}

type Secret = { readonly kind: "secret"; readonly environment: string } & SecretFields;
type Bind = { readonly kind: "bind"; readonly target: BindingRow["kind"]; readonly name: string; readonly environment: string };
type UnbindTrack = { readonly kind: "unbind"; readonly target: "track"; readonly name: string };

/** A change the owner signs, as the page sends it. */
export type SignedChange = Secret | Bind | UnbindTrack;

/** Exactly what the owner signs, in the form it is stored in. */
export type SignedContent = (Secret | Bind | (UnbindTrack & { readonly environment: string | null })) & { readonly at: string };

/** A change that needs no signature: it takes access away, or gives none. */
export type UnsignedChange =
  | { readonly kind: "create"; readonly environment: string }
  | { readonly kind: "remove-secret"; readonly environment: string; readonly secret: string }
  | { readonly kind: "remove-environment"; readonly environment: string }
  | { readonly kind: "bind-none"; readonly track: string }
  | { readonly kind: "unbind"; readonly target: BindingRow["kind"]; readonly name: string };

/** What a challenge answers beside the passkey's `options`. */
export interface ChallengeAnswer {
  readonly content: SignedContent;
  /** The entry or the binding that stands now. */
  readonly before?: EntryRow | BindingRow;
  /** For the removal of a track's binding: each bound repo, whose environment the track's workers could then get. */
  readonly repos?: readonly { readonly repo: string; readonly environment: string }[];
}
