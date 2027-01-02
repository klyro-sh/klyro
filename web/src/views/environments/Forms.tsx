import { type FormEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { safeText } from "../../../../src/text";
import { DEFAULT_HEADER, DEFAULT_PREFIX, type EntryRow, type EnvironmentsView, isWildcard, type SignedChange } from "../../../../src/web/shared-environments";
import { Button, Checkbox, ListField, Select, TextField } from "../../components";
import { trackOptions } from "../../track-choices";
import { useTrackNames } from "../../track-names";
import { Refused } from "./Refused";
import { useChallenge } from "./use-challenge";
import { type Asked, canStore, type Challenge, PLAIN, variableOf } from "./words";

export interface FormProps {
  /** The environments as the page showed them when the form opened: a later read never changes the form. */
  readonly base: EnvironmentsView;
  readonly readAgain: () => Promise<EnvironmentsView>;
  readonly onChallenge: (asked: Asked, challenge: Challenge) => void;
  readonly onClose: () => void;
  /** The Next button, for the page to give the focus back to. */
  readonly nextRef: RefObject<HTMLButtonElement | null>;
}

/** A form over one signed change: Next asks for its challenge, and a refusal shows beside what was typed. `change` is undefined while a field is empty. */
export function ChangeForm({ title, change, onNone, base, readAgain, onChallenge, onClose, nextRef, children }: FormProps & { title: string; change: SignedChange | undefined; onNone?: (() => void) | undefined; children: ReactNode }) {
  const form = useRef<HTMLFormElement>(null);
  const asking = useChallenge(readAgain, onChallenge);
  useEffect(() => form.current?.querySelector<HTMLElement>("input, .k-select")?.focus(), []);
  const next = (event: FormEvent) => {
    event.preventDefault();
    if (asking.busy) return;
    if (onNone !== undefined) onNone();
    else if (change !== undefined) void asking.ask({ change, base });
  };
  return (
    <form ref={form} className="environments-form" aria-label={title} onSubmit={next}>
      <h2>{title}</h2>
      {children}
      <Refused text={asking.error} />
      <div className="environments-form-actions">
        <Button ref={nextRef} type="submit" busy={asking.busy} disabled={change === undefined && onNone === undefined}>
          Next
        </Button>
        {asking.again !== undefined && (
          <Button variant="secondary" disabled={change === undefined} onClick={() => change !== undefined && void asking.ask({ change, base }, true)}>
            Look again
          </Button>
        )}
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** Adds a secret to an environment, or edits the one of `entry`. It checks only for empty fields: the server has the rules. */
export function SecretForm({ environment, entry, ...form }: FormProps & { environment: string; entry?: EntryRow | undefined }) {
  const [name, setName] = useState(entry?.secret ?? "");
  const [hosts, setHosts] = useState<readonly string[]>(entry?.hosts ?? []);
  const [host, setHost] = useState("");
  const [wildcard, setWildcard] = useState(entry?.wildcard ?? false);
  const [header, setHeader] = useState(entry?.header ?? DEFAULT_HEADER);
  const [prefix, setPrefix] = useState(entry?.prefix ?? DEFAULT_PREFIX);
  // Undefined until the owner edits it: it follows the name.
  const [ownVariable, setVariable] = useState(entry?.variable);
  const secret = name.trim();
  const variable = ownVariable ?? variableOf(secret);

  const typed = host.trim();
  const all = typed === "" || hosts.includes(typed) ? hosts : [...hosts, typed];
  const anyWildcard = all.some(isWildcard);
  const complete = secret !== "" && all.length > 0 && header.trim() !== "" && variable.trim() !== "";
  const change: SignedChange | undefined = complete
    ? { kind: "secret", environment, secret, hosts: all, wildcard: anyWildcard && wildcard, header: header.trim(), prefix: prefix.trim(), variable: variable.trim() }
    : undefined;

  const there = form.base.environments.find((e) => e.name === environment)?.secrets.map((s) => s.secret) ?? [];
  const free = form.base.stored?.filter((n) => !there.includes(n)) ?? [];
  return (
    <ChangeForm {...form} change={change} title={safeText(entry === undefined ? `Add a secret to ${environment}` : `Edit ${entry.secret} in ${environment}`)}>
      <p className="notice">
        Never put the key itself here: this form does not ask for it.{" "}
        {canStore(form.base) ? (
          <>“{form.base.stored?.includes(secret) === true ? "Replace the value" : "Store a value"}” on this page puts it in the secret store.</>
        ) : (
          <>
            Store it with <code>{"klyro secret set <name>"}</code> in a terminal.
          </>
        )}
      </p>
      {entry === undefined ? (
        <TextField {...PLAIN} label="Name" value={name} onChange={(e) => setName(e.target.value)} hint={free.length > 0 ? `Stored and not in this environment yet: ${free.map(safeText).join(", ")}` : "The name the value is stored under"} />
      ) : (
        <p>
          The secret <strong>{safeText(entry.secret)}</strong> of the environment <strong>{safeText(environment)}</strong>. To rename it, remove it and add another.
        </p>
      )}
      <ListField label="Hosts" items={hosts} onChange={setHosts} draft={host} onDraft={setHost} placeholder="api.example.com" hint="The only hosts the secret may go to" />
      {anyWildcard && <Checkbox label="Allow any subdomain" checked={wildcard} onChange={setWildcard} hint="A host that starts with *. needs this" />}
      <TextField {...PLAIN} label="Header" value={header} onChange={(e) => setHeader(e.target.value)} />
      <TextField {...PLAIN} label="Prefix" value={prefix} onChange={(e) => setPrefix(e.target.value)} hint="What stands before the value in the header; may be empty" />
      <TextField {...PLAIN} label="Variable" value={variable} onChange={(e) => setVariable(e.target.value)} hint="The environment variable a worker finds it under" />
    </ChangeForm>
  );
}

/** The value of "No environment" in the select: no environment's name, which starts with a letter. */
const NONE = "-";

/** Binds an environment to a track Klyro has, or to a repo. "No environment" for a track needs no signature, so `onNone` takes it. */
export function BindForm({ onNone, ...form }: FormProps & { onNone: (track: string) => void }) {
  const names = useTrackNames();
  const [target, setTarget] = useState<"track" | "repo">("track");
  const [track, setTrack] = useState("");
  const [repo, setRepo] = useState("");
  const [environment, setEnvironment] = useState("");
  const name = target === "track" ? track : repo.trim();
  const none = target === "track" && environment === NONE;
  const complete = name !== "" && environment !== "" && environment !== NONE;
  const environments = form.base.environments.map((e) => ({ value: e.name, label: safeText(e.name) }));
  return (
    <ChangeForm {...form} title="Bind an environment" change={complete ? { kind: "bind", target, name, environment } : undefined} onNone={none && name !== "" ? () => onNone(name) : undefined}>
      <Select
        label="Bind it to"
        value={target}
        options={[
          { value: "track", label: "A track" },
          { value: "repo", label: "A repo" },
        ]}
        onChange={(v) => setTarget(v === "repo" ? "repo" : "track")}
      />
      {target === "track" ? (
        <Select label="Track" value={track} options={[{ value: "", label: "Choose…" }, ...trackOptions(names.refs, names).map((o) => ({ value: o.value, label: safeText(o.label) }))]} onChange={setTrack} />
      ) : (
        <TextField {...PLAIN} label="Repo" value={repo} placeholder="owner/repo" onChange={(e) => setRepo(e.target.value)} />
      )}
      <Select
        label="Environment"
        value={target === "repo" && environment === NONE ? "" : environment}
        options={[{ value: "", label: "Choose…" }, ...environments, ...(target === "track" ? [{ value: NONE, label: "No environment, not even the repo's" }] : [])]}
        onChange={setEnvironment}
      />
    </ChangeForm>
  );
}
