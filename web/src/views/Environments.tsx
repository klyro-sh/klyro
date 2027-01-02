import { type MouseEvent, useEffect, useRef, useState } from "react";
import { safeText } from "../../../src/text";
import { type BindingRow, type CommandRow, type EntryRow, type EnvironmentsView, isWildcard, type UnsignedChange } from "../../../src/web/shared-environments";
import { CommandText } from "../command-text";
import { Badge, Button, EmptyState, ErrorState, LoadingState } from "../components";
import { useIdentity } from "../identity";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { CommandForm } from "./environments/CommandForm";
import { Commands } from "./environments/Commands";
import { ChangeDialog, SignDialog } from "./environments/Dialogs";
import { BindForm, SecretForm } from "./environments/Forms";
import { type Act, NoValue, type OnValue, Row, RowButton, StoreCommand, ValueButton, Warning } from "./environments/rows";
import { useChallenge } from "./environments/use-challenge";
import { ValueForm } from "./environments/ValueForm";
import { type Asked, canSign, canStore, type Challenge, environmentText, readEnvironments, sentAs, signedOn } from "./environments/words";
import { canDigest } from "../signed-config";
import { PasskeyNotice } from "./PasskeyNotice";
import "./environments.css";

/** The form that is open, with the environments as they were when it opened. */
type OpenForm = { readonly base: EnvironmentsView; /** Another number each time one opens, so that no field of the last one stays. */ readonly id: number } & FormKind;
type FormKind =
  | { readonly kind: "secret"; readonly environment: string; readonly entry?: EntryRow }
  | { readonly kind: "command"; readonly environment: string; readonly entry?: CommandRow }
  | { readonly kind: "bind" }
  /** `secret`: the name, when the button of a secret opened it. */
  | { readonly kind: "value"; readonly secret?: string };
type FormWanted = { readonly base: EnvironmentsView } & FormKind;
type OpenDialog =
  /** `form`: the open form asked for it, and closes once it is signed. */
  { readonly kind: "sign"; readonly asked: Asked; readonly challenge: Challenge; readonly form: boolean }
  /** `usedBy`: the broker commands that use the secret it removes, as the page showed them. */
  | { readonly kind: "change"; readonly change: UnsignedChange; readonly usedBy?: readonly string[] | undefined; readonly form: boolean };

/**
 * The environments: which secrets workers may use, and where. The localhost page alone has it. A change that gives
 * workers more is signed with the Mac's passkey over exactly what the server answered, and so is a
 * value the owner stores; none is ever shown.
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
  const change: OnChange = (event, what, usedBy) => {
    opener.current = event.currentTarget;
    asking.drop();
    setSaid(undefined);
    open({ kind: "change", change: what, usedBy, form: false });
  };
  const create: Act = (event) => change(event, { kind: "create", environment: "" });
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
  const formEnds = {
    readAgain,
    onChallenge: (asked: Asked, challenge: Challenge) => open({ kind: "sign", asked, challenge, form: true }),
    onClose: () => setForm(undefined),
    nextRef: formNext,
  };

  const view = polled.data;
  const valueOff = view === undefined || !canStore(view);
  const storeValue = view !== undefined && (
    <Button variant="secondary" disabled={valueOff} onClick={(e) => openForm(e, { kind: "value", base: view })}>
      Store a value
    </Button>
  );
  const error = asking.error ?? (said?.error === true ? said.text : undefined);
  const { again } = asking;
  return (
    <section className="view">
      <div className="view-head">
        <h1 ref={heading} tabIndex={-1}>
          Environments
        </h1>
        {view !== undefined && view.environments.length > 0 && (
          <div className="environments-form-actions">
            {storeValue}
            <Button onClick={create}>New environment</Button>
          </div>
        )}
      </div>
      <p className="muted environments-intro">Which secrets workers may use, and where. A worker on Claude Code that has a track, and whose network goes through Klyro's egress proxy, can use the secrets of the environment bound to that track or, when the track has no binding, to its repo. The worker sees each secret's name, hosts and header, and a placeholder for its value.</p>
      {polled.error !== undefined && <ErrorState title="Could not load the environments" message={<CommandText text={safeText(polled.error)} />} onRetry={() => void polled.reload()} />}
      {view === undefined && polled.error === undefined && <LoadingState />}
      {view !== undefined && (
        <>
          <PasskeyState view={view} />
          {view.stored === undefined && view.environments.length > 0 && (
            <p className="notice">
              The secret store could not be listed, so this page cannot tell whether a value is stored. <code>klyro secret list</code> in a terminal says why.
            </p>
          )}
          {valueOff && (
            <div className="environments-terminal">
              {canSign(view) && !canDigest() && <p className="small">This browser cannot sign a value on this page.</p>}
              <StoreCommand />
            </div>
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
              {...formEnds}
            />
          )}
          {form?.kind === "command" && <CommandForm key={form.id} base={form.base} environment={form.environment} entry={form.entry} {...formEnds} />}
          {form?.kind === "value" && (
            <ValueForm
              key={form.id}
              base={form.base}
              secret={form.secret}
              readAgain={readAgain}
              onDone={(next, text, still) => {
                show(next);
                setSaid({ text });
                if (still) setForm(undefined);
              }}
              onLate={ends.onLate}
              onClose={formEnds.onClose}
            />
          )}
          {form?.kind === "bind" && (
            <BindForm
              key={form.id}
              base={form.base}
              {...formEnds}
              onNone={(track) => open({ kind: "change", change: { kind: "bind-none", track }, form: true })}
            />
          )}
          {view.environments.length === 0 && (
            <EmptyState title="No environments yet" action={
                <div className="environments-form-actions">
                  <Button onClick={create}>New environment</Button>
                  {storeValue}
                </div>
              }
            >
              An environment is a named set of secrets, each with the only hosts it may go to. You bind it to a track or a repo, whose workers may then use them.
            </EmptyState>
          )}
          {view.environments.map(({ name, secrets, commands }) => (
            <EnvironmentSection
              key={name}
              view={view}
              name={name}
              secrets={secrets}
              commands={commands}
              valueOff={valueOff}
              onValue={(e, secret) => openForm(e, { kind: "value", secret, base: view })}
              onAdd={(e) => openForm(e, { kind: "secret", environment: name, base: view })}
              onEdit={(e, entry) => openForm(e, { kind: "secret", environment: name, entry, base: view })}
              onSign={(e, { secret, hosts, wildcard, header, prefix, variable }) => sign(e, { base: view, change: { kind: "secret", environment: name, secret, hosts, wildcard, header, prefix, variable } })}
              onAddCommand={(e) => openForm(e, { kind: "command", environment: name, base: view })}
              onEditCommand={(e, entry) => openForm(e, { kind: "command", environment: name, entry, base: view })}
              onSignCommand={(e, { command, program, args, variables }) => sign(e, { base: view, change: { kind: "command", environment: name, command, program, args, variables } })}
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
      {dialog?.kind === "change" && <ChangeDialog {...ends} change={dialog.change} usedBy={dialog.usedBy} onDone={done("The change is made.", dialog.form)} />}
    </section>
  );
}

/** Why the actions that sign are off, when they are. */
function PasskeyState({ view }: { view: EnvironmentsView }) {
  const { view: identity } = useIdentity();
  const access = <a href="/settings?section=access">Settings, Access</a>;
  if (canSign(view)) return null;
  if (view.passkey === "unreadable") {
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

/** A track by its short name, with its ref in the title; a repo by its own. */
function Target({ kind, target }: Pick<BindingRow, "kind" | "target">) {
  const { nameOf } = useTrackNames();
  return kind === "track" ? <span title={safeText(target)}>{safeText(nameOf(target))}</span> : <span>{safeText(target)}</span>;
}

type OnChange = (event: MouseEvent<HTMLElement>, change: UnsignedChange, usedBy?: readonly string[]) => void;

interface SectionProps {
  readonly view: EnvironmentsView;
  readonly name: string;
  readonly secrets: readonly EntryRow[];
  readonly commands: readonly CommandRow[];
  /** No value can be stored on the page. */
  readonly valueOff: boolean;
  readonly onValue: OnValue;
  readonly onAdd: Act;
  readonly onEdit: (event: MouseEvent<HTMLElement>, entry: EntryRow) => void;
  readonly onSign: (event: MouseEvent<HTMLElement>, entry: EntryRow) => void;
  readonly onAddCommand: Act;
  readonly onEditCommand: (event: MouseEvent<HTMLElement>, entry: CommandRow) => void;
  readonly onSignCommand: (event: MouseEvent<HTMLElement>, entry: CommandRow) => void;
  readonly onChange: OnChange;
}

function EnvironmentSection({ view, name, secrets, commands, valueOff, onValue, onAdd, onEdit, onSign, onAddCommand, onEditCommand, onSignCommand, onChange }: SectionProps) {
  const off = !canSign(view);
  const bound = view.bindings.filter((b) => b.environment === name);
  const now = new Date();
  return (
    <section aria-label={safeText(name)}>
      <div className="environments-head">
        <h2>{safeText(name)}</h2>
        <Button variant="secondary" aria-label={safeText(`Add a secret to ${name}`)} disabled={off} onClick={onAdd}>
          Add a secret
        </Button>
        <Button variant="secondary" aria-label={safeText(`Add a broker command to ${name}`)} disabled={off} onClick={onAddCommand}>
          Add a broker command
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
                  {view.stored?.includes(entry.secret) === true && <ValueButton secret={entry.secret} about={`${entry.secret} in ${name}`} stored off={valueOff} onValue={onValue} />}
                  <RowButton label="Edit" about={`${entry.secret} in ${name}`} disabled={off} onClick={(e) => onEdit(e, entry)} />
                  <RowButton label="Remove" about={`${entry.secret} in ${name}`} onClick={(e) => onChange(e, { kind: "remove-secret", environment: name, secret: entry.secret }, usersOf(commands, entry.secret))} />
                </>
              }
            >
              <h3>{safeText(entry.secret)}</h3>
              <Warning why={entry.why} />
              <ul className="environments-hosts" aria-label="Hosts">
                {entry.hosts.map((host) => (
                  <li key={host}>
                    {safeText(host)} {isWildcard(host) && <Badge>any subdomain</Badge>}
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
              {view.stored !== undefined && !view.stored.includes(entry.secret) && <NoValue secret={entry.secret} about={`${entry.secret} in ${name}`} off={valueOff} onValue={onValue} />}
            </Row>
          ))}
        </ul>
      )}
      {commands.length > 0 && (
        <Commands
          environment={name}
          commands={commands}
          stored={view.stored}
          off={off}
          valueOff={valueOff}
          onValue={onValue}
          onEdit={onEditCommand}
          onSign={onSignCommand}
          onRemove={(e, { command }) => onChange(e, { kind: "remove-command", environment: name, command })}
        />
      )}
    </section>
  );
}

/** The names of the commands that use a secret, whether they count or not. */
const usersOf = (commands: readonly CommandRow[], secret: string): string[] => commands.filter(({ variables }) => variables.some((v) => v.secret === secret)).map(({ command }) => command);

interface BindingsProps {
  readonly view: EnvironmentsView;
  readonly onBind: Act;
  readonly onSign: (event: MouseEvent<HTMLElement>, binding: BindingRow) => void;
  readonly onUnbindSigned: (event: MouseEvent<HTMLElement>, track: string) => void;
  readonly onChange: OnChange;
}

function Bindings({ view, onBind, onSign, onUnbindSigned, onChange }: BindingsProps) {
  const off = !canSign(view);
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
