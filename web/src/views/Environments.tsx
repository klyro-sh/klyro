import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { commandText, safeText } from "../../../src/text";
import type { BindingRow, EntryRow, EnvironmentsView } from "../../../src/web/shared-environments";
import { CommandText } from "../command-text";
import { Badge, Button, EmptyState, ErrorState, LoadingState } from "../components";
import { useIdentity } from "../identity";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { ChangeDialog, SignDialog } from "./environments/Dialogs";
import { BindForm, SecretForm } from "./environments/Forms";
import { useChallenge } from "./environments/use-challenge";
import { type Asked, type Challenge, environmentText, type PageChange, readEnvironments, sentAs, signedOn } from "./environments/words";
import { PasskeyNotice } from "./PasskeyNotice";
import "./environments.css";

/** The form that is open, with the environments as they were when it opened. */
type OpenForm = { readonly base: EnvironmentsView; /** Another number each time one opens, so that no field of the last one stays. */ readonly id: number } & FormKind;
type FormKind = { readonly kind: "secret"; readonly environment: string; readonly entry?: EntryRow } | { readonly kind: "bind" };
type FormWanted = { readonly base: EnvironmentsView } & FormKind;
type OpenDialog =
  /** `form`: the open form asked for it, and closes once it is signed. */
  { readonly kind: "sign"; readonly asked: Asked; readonly challenge: Challenge; readonly form: boolean } | { readonly kind: "change"; readonly change: PageChange; readonly form: boolean };

/**
 * The environments: which secrets workers may use, and where. The localhost page alone has it. A change that gives
 * workers more is signed with the Mac's passkey over exactly what the server answered; no value of a secret is shown
 * or asked for.
 */
export function Environments() {
  // An answer of a change shows at once through the same poll, so a read sent before it never replaces it.
  const given = useRef<EnvironmentsView>(undefined);
  const polled = usePoll(
    async () => {
      const answer = given.current;
      given.current = undefined;
      return answer ?? readEnvironments();
    },
    60_000,
    { on: [], always: true },
  );
  const show = (view: EnvironmentsView) => {
    given.current = view;
    void polled.reload();
  };
  const readAgain = async () => {
    const view = await readEnvironments();
    show(view);
    return view;
  };

  const [form, setForm] = useState<OpenForm>();
  const [dialog, setDialog] = useState<OpenDialog>();
  const [said, setSaid] = useState<{ readonly text: string; readonly error?: true }>();
  // One dialog at a time: a challenge that arrives while another is shown is dropped, not swapped in under the owner's eyes.
  const open = (next: OpenDialog) => setDialog((now) => now ?? next);
  const asking = useChallenge(readAgain, (asked, challenge) => open({ kind: "sign", asked, challenge, form: false }));

  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement>(undefined);
  const formNext = useRef<HTMLButtonElement>(null);
  const formOpener = useRef<HTMLElement>(undefined);
  // Once a form or a dialog is gone, the focus goes back to the button that opened it, or to the heading when that is gone too.
  const wasOpen = useRef<{ form: boolean; dialog: OpenDialog | undefined }>({ form: false, dialog: undefined });
  useEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = { form: form !== undefined, dialog };
    const closed = (was.dialog !== undefined && dialog === undefined) || (was.form && form === undefined);
    if (!closed || dialog !== undefined || (document.activeElement !== null && document.activeElement !== document.body)) return;
    const formClosed = was.form && form === undefined;
    // The dialog of a form that is still open was asked for with its Next button.
    const next = was.dialog?.form === true && !formClosed ? formNext.current : null;
    const button = next ?? (formClosed ? formOpener.current : opener.current);
    (button?.isConnected === true && !button.matches(":disabled") ? button : heading.current)?.focus();
  }, [form, dialog]);

  const forms = useRef(0);
  const openForm = (event: MouseEvent<HTMLElement>, next: FormWanted) => {
    formOpener.current = event.currentTarget;
    asking.drop();
    setSaid(undefined);
    forms.current += 1;
    setForm({ ...next, id: forms.current });
  };
  const change = (event: MouseEvent<HTMLElement>, what: PageChange) => {
    opener.current = event.currentTarget;
    asking.drop();
    setSaid(undefined);
    open({ kind: "change", change: what, form: false });
  };
  const sign = (event: MouseEvent<HTMLElement>, asked: Asked) => {
    opener.current = event.currentTarget;
    setSaid(undefined);
    void asking.ask(asked);
  };
  const done = (text: string, ofForm: boolean) => (view: EnvironmentsView, still: boolean) => {
    show(view);
    setSaid({ text });
    if (!still) return;
    setDialog(undefined);
    if (ofForm) setForm(undefined);
  };
  const ends = { readAgain, onClose: () => setDialog(undefined), onLate: (text: string) => setSaid({ text, error: true }) };

  const view = polled.data;
  const error = asking.error ?? (said?.error === true ? said.text : undefined);
  const { again } = asking;
  return (
    <section className="view">
      <div className="view-head">
        <h1 ref={heading} tabIndex={-1}>
          Environments
        </h1>
        {view !== undefined && view.environments.length > 0 && <Button onClick={(e) => change(e, { kind: "create", environment: "" })}>New environment</Button>}
      </div>
      <p className="muted environments-intro">Which secrets workers may use, and where. No worker gets a secret yet: that part of Klyro is still to come.</p>
      {polled.error !== undefined && <ErrorState title="Could not load the environments" message={<CommandText text={safeText(polled.error)} />} onRetry={() => void polled.reload()} />}
      {view === undefined && polled.error === undefined && <LoadingState />}
      {view !== undefined && (
        <>
          <PasskeyState passkey={view.passkey} />
          {view.stored === undefined && view.environments.length > 0 && (
            <p className="notice">
              The secret store could not be listed, so this page cannot tell whether a value is stored. <code>klyro secret list</code> in a terminal says why.
            </p>
          )}
          <div className="environments-said">
            <p className={error !== undefined ? "status error" : "status"} role="status">
              <CommandText text={error ?? said?.text ?? ""} />
            </p>
            {again !== undefined && (
              <Button variant="secondary" busy={asking.busy} onClick={() => void asking.ask(again, true)}>
                Look again
              </Button>
            )}
          </div>
          {form?.kind === "secret" && (
            <SecretForm
              key={form.id}
              base={form.base}
              environment={form.environment}
              entry={form.entry}
              readAgain={readAgain}
              onChallenge={(asked, challenge) => open({ kind: "sign", asked, challenge, form: true })}
              onClose={() => setForm(undefined)}
              nextRef={formNext}
            />
          )}
          {form?.kind === "bind" && (
            <BindForm
              key={form.id}
              base={form.base}
              readAgain={readAgain}
              onChallenge={(asked, challenge) => open({ kind: "sign", asked, challenge, form: true })}
              onNone={(track) => open({ kind: "change", change: { kind: "bind-none", track }, form: true })}
              onClose={() => setForm(undefined)}
              nextRef={formNext}
            />
          )}
          {view.environments.length === 0 && (
            <EmptyState title="No environments yet" action={<Button onClick={(e) => change(e, { kind: "create", environment: "" })}>New environment</Button>}>
              An environment is a named set of secrets, each with the only hosts it may go to. You bind it to a track or a repo, whose workers may then use them.
            </EmptyState>
          )}
          {view.environments.map(({ name, secrets }) => (
            <EnvironmentSection
              key={name}
              view={view}
              name={name}
              secrets={secrets}
              onAdd={(e) => openForm(e, { kind: "secret", environment: name, base: view })}
              onEdit={(e, entry) => openForm(e, { kind: "secret", environment: name, entry, base: view })}
              onSign={(e, { secret, hosts, wildcard, header, prefix, variable }) => sign(e, { base: view, change: { kind: "secret", environment: name, secret, hosts, wildcard, header, prefix, variable } })}
              onChange={change}
            />
          ))}
          {(view.environments.length > 0 || view.bindings.length > 0) && (
            <Bindings
              view={view}
              onBind={(e) => openForm(e, { kind: "bind", base: view })}
              onSign={(e, binding) => {
                const { environment } = binding;
                if (environment !== null) sign(e, { base: view, change: { kind: "bind", target: binding.kind, name: binding.target, environment } });
              }}
              onUnbindSigned={(e, track) => sign(e, { base: view, change: { kind: "unbind", target: "track", name: track } })}
              onChange={change}
            />
          )}
        </>
      )}
      {dialog?.kind === "sign" && <SignDialog {...ends} asked={dialog.asked} first={dialog.challenge} onDone={done("Signed and stored.", dialog.form)} />}
      {dialog?.kind === "change" && <ChangeDialog {...ends} change={dialog.change} onDone={done("The change is made.", dialog.form)} />}
    </section>
  );
}

/** Why the actions that sign are off, when they are. */
function PasskeyState({ passkey }: { passkey: EnvironmentsView["passkey"] }) {
  const { view: identity } = useIdentity();
  const access = <a href="/settings?section=access">Settings, Access</a>;
  if (passkey === "registered") return null;
  if (passkey === "unreadable") {
    return (
      <div className="notice">
        The Mac’s passkey cannot be read, so nothing can be signed here. Remove it with <code>klyro passkey remove</code> in a terminal, then register a new one in {access}.
      </div>
    );
  }
  if (identity?.signIn === true) {
    return (
      <>
        <p>What gives workers more is signed with a passkey, and this Mac has none.</p>
        <PasskeyNotice linkToAccess />
      </>
    );
  }
  return <div className="notice">What gives workers more is signed with a passkey, and this Mac has none. Register one in {access}.</div>;
}

type Act = (event: MouseEvent<HTMLElement>) => void;

/** A track by its short name, with its ref in the title; a repo by its own. */
function Target({ kind, target }: Pick<BindingRow, "kind" | "target">) {
  const { nameOf } = useTrackNames();
  return kind === "track" ? <span title={safeText(target)}>{safeText(nameOf(target))}</span> : <span>{safeText(target)}</span>;
}

function Warning({ why }: { why: string | undefined }) {
  if (why === undefined) return null;
  return (
    <p className="environments-why">
      <Badge tone="warn">Does not count</Badge> {safeText(why)}
    </p>
  );
}

/** A text button whose name says what it is about: the page has many of each. */
function RowButton({ label, about, disabled, onClick }: { label: string; about: string; disabled?: boolean; onClick: Act }) {
  return (
    <Button variant="text" aria-label={safeText(`${label}: ${about}`)} disabled={disabled} onClick={onClick}>
      {label}
    </Button>
  );
}

function Row({ children, actions }: { children: ReactNode; actions: ReactNode }) {
  return (
    <li className="environments-row">
      <div className="environments-body">{children}</div>
      <div className="environments-actions">{actions}</div>
    </li>
  );
}

interface SectionProps {
  readonly view: EnvironmentsView;
  readonly name: string;
  readonly secrets: readonly EntryRow[];
  readonly onAdd: Act;
  readonly onEdit: (event: MouseEvent<HTMLElement>, entry: EntryRow) => void;
  readonly onSign: (event: MouseEvent<HTMLElement>, entry: EntryRow) => void;
  readonly onChange: (event: MouseEvent<HTMLElement>, change: PageChange) => void;
}

function EnvironmentSection({ view, name, secrets, onAdd, onEdit, onSign, onChange }: SectionProps) {
  const off = view.passkey !== "registered";
  const bound = view.bindings.filter((b) => b.environment === name);
  const now = new Date();
  return (
    <section aria-label={safeText(name)}>
      <div className="environments-head">
        <h2>{safeText(name)}</h2>
        <Button variant="secondary" aria-label={safeText(`Add a secret to ${name}`)} disabled={off} onClick={onAdd}>
          Add a secret
        </Button>
        <RowButton label="Remove" about={name} onClick={(e) => onChange(e, { kind: "remove-environment", environment: name })} />
      </div>
      <p className="muted small environments-bound">
        {bound.length === 0 && "Nothing is bound to it."}
        {bound.map((b, i) => (
          <span key={`${b.kind} ${b.target}`}>
            {i === 0 ? "Bound to " : ", "}
            <Target {...b} />
          </span>
        ))}
      </p>
      {secrets.length === 0 ? (
        <p className="muted">No secrets yet.</p>
      ) : (
        <ul className="environments-list">
          {secrets.map((entry) => (
            <Row
              key={entry.secret}
              actions={
                <>
                  {entry.why !== undefined && <RowButton label="Sign again" about={`${entry.secret} in ${name}`} disabled={off} onClick={(e) => onSign(e, entry)} />}
                  <RowButton label="Edit" about={`${entry.secret} in ${name}`} disabled={off} onClick={(e) => onEdit(e, entry)} />
                  <RowButton label="Remove" about={`${entry.secret} in ${name}`} onClick={(e) => onChange(e, { kind: "remove-secret", environment: name, secret: entry.secret })} />
                </>
              }
            >
              <h3>{safeText(entry.secret)}</h3>
              <Warning why={entry.why} />
              <ul className="environments-hosts" aria-label="Hosts">
                {entry.hosts.map((host) => (
                  <li key={host}>
                    {safeText(host)} {host.startsWith("*.") && <Badge>any subdomain</Badge>}
                  </li>
                ))}
              </ul>
              <p>
                <code>{sentAs(entry)}</code>
              </p>
              <p>
                <code>{safeText(entry.variable)}</code>
              </p>
              <p className="muted small">{signedOn(entry.at, now)}</p>
              {view.stored !== undefined && !view.stored.includes(entry.secret) && <NoValue secret={entry.secret} />}
            </Row>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The secret store has no value under the name: the command that stores one, to copy. */
function NoValue({ secret }: { secret: string }) {
  const [copied, setCopied] = useState(false);
  const command = commandText(["klyro", "secret", "set", secret]);
  return (
    <p className="small">
      No value is stored under this name. Store it in a terminal: <code>{command}</code>{" "}
      {typeof navigator !== "undefined" && navigator.clipboard !== undefined && (
        <Button
          variant="text"
          aria-label={`${copied ? "Copied" : "Copy"}: ${command}`}
          onClick={() =>
            void navigator.clipboard.writeText(command).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      )}
    </p>
  );
}

interface BindingsProps {
  readonly view: EnvironmentsView;
  readonly onBind: Act;
  readonly onSign: (event: MouseEvent<HTMLElement>, binding: BindingRow) => void;
  readonly onUnbindSigned: (event: MouseEvent<HTMLElement>, track: string) => void;
  readonly onChange: (event: MouseEvent<HTMLElement>, change: PageChange) => void;
}

function Bindings({ view, onBind, onSign, onUnbindSigned, onChange }: BindingsProps) {
  const off = view.passkey !== "registered";
  // As the server decides it: any repo's binding, whether it counts or not, is one the track's workers could then get.
  const anyRepo = view.bindings.some((b) => b.kind === "repo");
  return (
    <section aria-labelledby="environments-bindings">
      <div className="environments-head">
        <h2 id="environments-bindings">Bindings</h2>
        <Button variant="secondary" aria-label="Bind an environment" disabled={off || view.environments.length === 0} onClick={onBind}>
          Bind
        </Button>
      </div>
      {view.bindings.length === 0 && <p className="muted">Nothing is bound, so no worker may use a secret.</p>}
      <ul className="environments-list">
        {view.bindings.map((binding) => {
          const { kind, target, environment, why } = binding;
          const signed = kind === "track" && anyRepo;
          return (
            <Row
              key={`${kind} ${target}`}
              actions={
                <>
                  {why !== undefined && environment !== null && <RowButton label="Sign again" about={`the binding of ${target}`} disabled={off} onClick={(e) => onSign(e, binding)} />}
                  {kind === "track" && environment !== null && <RowButton label="No environment" about={target} onClick={(e) => onChange(e, { kind: "bind-none", track: target })} />}
                  <RowButton
                    label="Remove"
                    about={`the binding of ${target}`}
                    disabled={signed && off}
                    onClick={(e) => (signed ? onUnbindSigned(e, target) : onChange(e, { kind: "unbind", target: kind, name: target }))}
                  />
                </>
              }
            >
              <p>
                <strong>
                  <Target kind={kind} target={target} />
                </strong>{" "}
                <span className="muted">{kind}</span>
              </p>
              <p>{environmentText(environment)}</p>
              <Warning why={why} />
            </Row>
          );
        })}
      </ul>
    </section>
  );
}
