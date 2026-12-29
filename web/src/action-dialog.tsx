import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { type ActionRequest, type ActionResult, actionCommand } from "../../src/web/shared-actions";
import { Button, Checkbox, Dialog, NumberField, Select, TextField } from "./components";
import { changed } from "./live";
import type { Failed } from "./failed";
import { nothingDone, runAction } from "./run-action";
import { macPasskey } from "./signed-config";
import { released } from "./usePoll";

/** One input of an action's dialog. */
export type Field =
  | { readonly name: string; readonly label: string; readonly type: "text" | "textarea"; readonly initial?: string; readonly placeholder?: string }
  | { readonly name: string; readonly label: string; readonly type: "number"; readonly initial: number; readonly min: number; readonly max: number }
  | { readonly name: string; readonly label: string; readonly type: "checkbox"; readonly initial?: boolean }
  | { readonly name: string; readonly label: string; readonly type: "select"; readonly options: readonly string[]; readonly initial: string };

type Values = Readonly<Record<string, string | number | boolean>>;

/** What a dialog asks before an action runs, and what it shows first. */
export interface ActionSpec {
  readonly title: string;
  /** What the action is about, on a line of its own before `text`: others may have written it. */
  readonly about?: string;
  /** The problems an action on several is about, closed until the owner opens them; shown as text, before `text`. */
  readonly quotes?: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  readonly text?: string;
  readonly fields?: readonly Field[];
  /** The request for the values typed; undefined while they are not complete. */
  readonly build: (values: Values) => ActionRequest | undefined;
  readonly runLabel: string;
  /** For an action signed once the Mac has a passkey: what the dialog then says, and what it says when that cannot be read. It reads that first, and nothing runs before. */
  readonly signed?: { readonly note: string; readonly failed: Failed };
  /** Run at once when the dialog opens, such as a peek before a choice, or a dry run before the real one. */
  readonly preview?: ActionRequest;
  /** Shown after it ran, with the session a start made. */
  readonly after?: (result: ActionResult) => ReactNode;
  /** After an error the fields and the run button stay beside it, so that what was typed can be sent again. */
  readonly keepsFields?: boolean;
  /** After an error the views read again too, since the request was about something that changed. The run button goes: the owner asks again from what is shown then. */
  readonly rereads?: boolean;
  /** Nothing to confirm: the dialog runs it as it opens (a peek). */
  readonly auto?: boolean;
}

interface Host {
  /** The page is the Tailscale origin: `runAction` signs `track-pause`, `ticket-priority`, `away` and, once the Mac has a passkey, `approve-merge` and `settle-notice` with a remote passkey. */
  readonly remote: boolean;
  /** Served over Tailscale with `remote.full` on: the owner's actions show there too. */
  readonly full: boolean;
  /** Whether the owner's actions show on this page: on localhost, or over Tailscale with `remote.full` on. */
  readonly canAct: boolean;
  /** Whether the dialog is open. */
  readonly open: boolean;
  /** Opens the dialog: the command, any inputs, Run and Cancel; then what it did. */
  ask(spec: ActionSpec): void;
  /** Closes the dialog, for a view that goes from the page while its dialog is open. */
  close(): void;
}

const HostContext = createContext<Host>({ remote: false, full: false, canAct: true, open: false, ask: () => {}, close: () => {} });

export function useActions(): Host {
  return useContext(HostContext);
}

/** Whether the action dialog is open. It renders the caller again as that changes, which a FocusKeeper needs: it moves the focus only on a render after the close. */
export function useDialogOpen(): boolean {
  return useContext(HostContext).open;
}

/** Holds the one action dialog of the page. */
export function ActionHost({ remote, full = false, children }: { remote: boolean; full?: boolean; children: ReactNode }) {
  const [spec, setSpec] = useState<ActionSpec>();
  const [opened, setOpened] = useState(0);
  // A view that put off a reload while the dialog was open shows the newest data once it is gone.
  useEffect(() => {
    if (spec === undefined) released();
  }, [spec]);
  const host: Host = {
    remote,
    full,
    canAct: !remote || full,
    open: spec !== undefined,
    ask: (next) => {
      setSpec(next);
      setOpened((n) => n + 1);
    },
    close: () => setSpec(undefined),
  };
  return (
    <HostContext.Provider value={host}>
      {children}
      {spec !== undefined && <ActionDialog key={opened} spec={spec} remote={remote} onClose={() => setSpec(undefined)} />}
    </HostContext.Provider>
  );
}

interface Outcome {
  readonly result?: ActionResult;
  readonly error?: string;
  /** The command a failed action stands for, shown with its error. */
  readonly command?: string;
}

function ActionDialog({ spec, remote, onClose }: { spec: ActionSpec; remote: boolean; onClose: () => void }) {
  const [values, setValues] = useState<Values>(() => Object.fromEntries((spec.fields ?? []).map((f) => [f.name, f.initial ?? (f.type === "checkbox" ? false : "")])));
  const [preview, setPreview] = useState<Outcome>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [busy, setBusy] = useState(false);
  // Whether the Mac has a passkey, read only for an action it signs; undefined until then.
  const [passkey, setPasskey] = useState<boolean>();
  const checking = spec.signed !== undefined && passkey === undefined;
  const request = spec.build(values);
  const failed = spec.keepsFields === true && outcome?.error !== undefined;
  /** Whether the dialog still asks: nothing ran yet, or what ran failed and may be sent again. */
  const asking = outcome === undefined || failed;
  // Undefined for an action no command does; "…" while the values are not complete.
  const command = request !== undefined ? actionCommand(request) : "…";

  const run = async (what: ActionRequest, done: (o: Outcome) => void) => {
    setBusy(true);
    try {
      done({ result: await runAction(what, remote, passkey) });
    } catch (e) {
      // Of what just ran, which may be the preview.
      const ranCommand = actionCommand(what);
      done({ error: (e as Error).message, ...(ranCommand !== undefined ? { command: ranCommand } : {}) });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (spec.preview !== undefined) void run(spec.preview, setPreview);
    else if (spec.auto === true && request !== undefined) void run(request, setOutcome);
    const signed = spec.signed;
    if (signed !== undefined) macPasskey().then(setPasskey, (e: unknown) => setOutcome({ error: nothingDone(signed.failed, e) }));
    // Once, as the dialog opens.
  }, []);

  const go = async () => {
    if (request === undefined || checking) return;
    await run(request, (o) => {
      setOutcome(o);
      // An action that may be sent again can have been done although its answer was lost, so the views read again then too.
      if ((o.result !== undefined && request.kind !== "session-peek") || spec.keepsFields === true || spec.rereads === true) changed();
    });
  };

  return (
    <Dialog
      open
      title={spec.title}
      onClose={onClose}
      className="action-dialog"
      actions={
        <>
          {(asking || request?.kind === "session-peek") && (
            <Button disabled={busy || request === undefined || checking} onClick={() => void go()}>
              {busy ? "Running…" : asking ? spec.runLabel : "Again"}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            {outcome === undefined ? "Cancel" : "Close"}
          </Button>
        </>
      }
    >
      {spec.about !== undefined && <p>{spec.about}</p>}
      {spec.quotes !== undefined && (
        <details className="action-quotes">
          <summary>Show the {spec.quotes.length} problems</summary>
          <ul>
            {spec.quotes.map(({ id, text }) => (
              <li key={id}>
                <code>{id}</code> {text}
              </li>
            ))}
          </ul>
        </details>
      )}
      {spec.text !== undefined && <p>{spec.text}</p>}
      {outcome === undefined && checking && <p className="muted">Checking whether this needs your passkey…</p>}
      {outcome === undefined && passkey === true && <p>{spec.signed?.note}</p>}
      {preview !== undefined && <Shown outcome={preview} label="Preview" />}
      {asking && (spec.auto !== true || request === undefined) && (
        <>
          {(spec.fields ?? []).map((field) => (
            <FieldInput key={field.name} field={field} value={values[field.name]} onChange={(v) => setValues({ ...values, [field.name]: v })} />
          ))}
          {command !== undefined && <CommandLine verb="Runs" command={command} />}
        </>
      )}
      {/* While the fields stay, the command stands under them. */}
      {outcome !== undefined && <Shown outcome={failed && outcome.error !== undefined ? { error: outcome.error } : outcome} label="Result" />}
      {outcome?.result !== undefined && spec.after?.(outcome.result)}
    </Dialog>
  );
}

function CommandLine({ verb, command }: { verb: "Runs" | "Ran"; command: string }) {
  return (
    <p className="small">
      {verb}: <code>{command}</code>
    </p>
  );
}

function Shown({ outcome, label }: { outcome: Outcome; label: string }) {
  if (outcome.error !== undefined) {
    return (
      <div className="action-result" aria-label={label}>
        {outcome.command !== undefined && <CommandLine verb="Ran" command={outcome.command} />}
        <p className="status error">{`${label}: ${outcome.error}`}</p>
      </div>
    );
  }
  const r = outcome.result;
  if (r === undefined) return null;
  return (
    <div className="action-result" aria-label={label}>
      {r.command !== undefined && <CommandLine verb="Ran" command={r.command} />}
      <p>{r.text}</p>
      {r.lines !== undefined && r.lines.length > 0 && <pre className="screen">{r.lines.join("\n")}</pre>}
      {r.screen !== undefined && <pre className="screen">{r.screen}</pre>}
    </div>
  );
}

function FieldInput({ field, value, onChange }: { field: Field; value: string | number | boolean | undefined; onChange: (v: string | number | boolean) => void }) {
  const { label } = field;
  const text = String(value ?? "");
  switch (field.type) {
    case "checkbox":
      return <Checkbox label={label} checked={value === true} onChange={onChange} />;
    case "select":
      return <Select label={label} options={field.options.map((o) => ({ value: o, label: o === "" ? "Choose…" : o }))} value={text} onChange={onChange} />;
    case "number":
      // An empty field stays empty, so `build` gives no request.
      return <NumberField label={label} min={field.min} max={field.max} value={text} onChange={(v) => onChange(v === "" ? "" : Number(v))} />;
    case "textarea":
      return <TextField multiline label={label} value={text} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} />;
    case "text":
      return <TextField label={label} type="text" value={text} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} />;
  }
}
