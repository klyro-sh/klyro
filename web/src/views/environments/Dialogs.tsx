import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import type { EnvironmentsView, UnsignedChange } from "../../../../src/web/shared-environments";
import { Badge, Button, Dialog, FactList, TextField } from "../../components";
import { PromptError, signWithPasskey } from "../../passkey";
import { safeText } from "../../../../src/text";
import { visibleLine } from "../../visible-text";
import { Arguments, Exact, Variable } from "./Exact";
import { Refused } from "./Refused";
import { type Asked, askChallenge, type Challenge, changeCommand, changeEnvironment, changeText, isRefusal, type Marked, messageOf, PLAIN, type SignedField, signedFields, signEnvironment, signTitle, sinceOpened, unclear } from "./words";

interface DialogEnds {
  readonly readAgain: () => Promise<EnvironmentsView>;
  readonly onClose: () => void;
  /** The change was made. `open` is false when the owner closed the dialog before the answer. */
  readonly onDone: (view: EnvironmentsView, open: boolean) => void;
  /** An answer that failed after the owner closed the dialog. */
  readonly onLate: (text: string) => void;
}

/** Whether the dialog is still open, for an answer that comes later. */
function useOpen() {
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  return open;
}

/** Reads the environments again; false when that failed. */
const readOnce = (readAgain: () => Promise<EnvironmentsView>): Promise<boolean> =>
  readAgain().then(
    () => true,
    () => false,
  );

/** A list in which each item that is new or goes away says so. */
function MarkedList<T>({ items, show }: { items: readonly Marked<T>[]; show: (item: T) => ReactNode }) {
  return (
    <ul className="environments-hosts">
      {items.map(({ item, change }, i) => (
        <li key={i}>
          {change === "removed" ? <del>{show(item)}</del> : show(item)} {change !== undefined && <Badge tone={change === "added" ? "warn" : "neutral"}>{change}</Badge>}
        </li>
      ))}
    </ul>
  );
}

function FieldValue({ field }: { field: SignedField }) {
  if ("hosts" in field) return <MarkedList items={field.hosts} show={safeText} />;
  if ("variables" in field) return <MarkedList items={field.variables} show={(variable) => <Variable {...variable} />} />;
  if ("program" in field) {
    return (
      <>
        <Exact text={field.program} />
        {field.was !== undefined && (
          <span className="environments-was">
            {" "}
            <span className="muted">was:</span> <Exact text={field.was} />
          </span>
        )}
      </>
    );
  }
  if ("args" in field) {
    return (
      <>
        <Arguments args={field.args} />
        {field.was !== undefined && (
          <div className="environments-was">
            <span className="muted">was:</span> <Arguments args={field.was} />
          </div>
        )}
      </>
    );
  }
  if (field.was === undefined) return field.now;
  return (
    <>
      {field.now} <span className="muted environments-was">was: {field.was}</span>
    </>
  );
}

/** "ready": it may be signed. "spent": an assertion was posted and refused, so only a new challenge can be signed. "unclear": nobody knows whether it was made. */
type Step = "ready" | "spent" | "unclear";

/** Shows exactly what the server answered, and only then asks the passkey for it. What is posted is that content as it came. */
export function SignDialog({ asked, first, readAgain, onClose, onDone, onLate }: DialogEnds & { asked: Asked; first: Challenge }) {
  const open = useOpen();
  const [challenge, setChallenge] = useState(first);
  const [step, setStep] = useState<Step>("ready");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { content, before, options, repos } = challenge;
  // The dialog gives its first button the focus, which scrolls a long one to its end: it must open with what is signed in view.
  const intro = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const dialog = intro.current?.closest("dialog");
    if (dialog != null) dialog.scrollTop = 0;
  }, []);

  const sign = async () => {
    setBusy(true);
    setError(undefined);
    let assertion: unknown;
    try {
      assertion = await signWithPasskey(options);
    } catch (e) {
      setError(e instanceof PromptError && e.dismissed ? "The passkey prompt was closed or timed out. Nothing was changed." : `Nothing was signed: ${messageOf(e)}`);
      return setBusy(false);
    }
    // The owner closed the dialog while the prompt was open: that is a no.
    if (!open.current) return;
    try {
      onDone(await signEnvironment(content, assertion), open.current);
    } catch (e) {
      const refused = isRefusal(e);
      const text = refused ? messageOf(e) : unclear(e, await readOnce(readAgain));
      if (!open.current) return onLate(text);
      setStep(refused ? "spent" : "unclear");
      setError(text);
      setBusy(false);
    }
  };

  const lookAgain = async () => {
    // Whether a removal still needs a signature is for the page to say, from what it reads now.
    if (content.kind === "unbind") {
      onClose();
      return void readAgain().catch((e: unknown) => onLate(messageOf(e)));
    }
    setBusy(true);
    try {
      const { version } = await readAgain();
      const next = await askChallenge(asked.change, version);
      setChallenge(next);
      setStep("ready");
      setError(undefined);
    } catch (e) {
      setError(messageOf(e));
    }
    setBusy(false);
  };

  const since = sinceOpened(asked, challenge);
  const facts = signedFields(challenge).map((field) => ({ label: field.label, value: <FieldValue field={field} /> }));
  return (
    <Dialog
      open
      title={signTitle(challenge)}
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {step === "unclear" ? "Close" : "Cancel"}
          </Button>
          {step === "ready" && (
            <Button busy={busy} onClick={() => void sign()}>
              Sign with passkey
            </Button>
          )}
          {step === "spent" && (
            <Button busy={busy} onClick={() => void lookAgain()}>
              Look again
            </Button>
          )}
        </>
      }
    >
      {content.kind === "command" && (
        <p className="notice">
          Klyro runs this program outside the sandbox, with the secrets below in its environment, whenever a worker with this environment asks. Klyro refuses the shells and interpreters it knows by name; it cannot tell whether this program starts others or runs what it is given. Klyro refuses to run it while the program, or a file that an argument names by its full path, is where a worker can write. A program that it starts by its bare name is searched only in /usr/bin, /bin, /usr/sbin, /sbin, /opt/homebrew/bin and /usr/local/bin, in this order, without those that are missing or that a worker can write. Sign only for a program you know.
        </p>
      )}
      {content.kind === "command" && content.args.some((arg) => typeof arg !== "string") && (
        <p className="notice">
          The worker chooses what goes into each place. Check that none of them, with the text before it, can choose a host or a file: a number can be read as an address, and a word as a host’s name or a file’s.
        </p>
      )}
      <p ref={intro}>Your passkey signs exactly this:</p>
      {since !== undefined && <p className="notice">{since}</p>}
      <FactList facts={facts} />
      {before?.why !== undefined && <p>What stands now does not count: {safeText(before.why)}.</p>}
      {repos !== undefined && (
        <>
          <p>The track’s workers then get the environment of their ticket’s repo:</p>
          <ul className="environments-hosts">
            {repos.map(({ repo, environment }) => (
              <li key={repo}>
                {safeText(repo)}: {safeText(environment)}
              </li>
            ))}
          </ul>
        </>
      )}
      <Refused text={error} />
    </Dialog>
  );
}

/** Asks once for a change that needs no signature, with what workers lose and the command that does the same. A new environment also asks for its name. `usedBy`: the broker commands that use the secret it removes. */
export function ChangeDialog({ change: given, usedBy = [], readAgain, onClose, onDone, onLate }: DialogEnds & { change: UnsignedChange; usedBy?: readonly string[] | undefined }) {
  const open = useOpen();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [asks, setAsks] = useState(true);
  const [error, setError] = useState<string>();
  const change: UnsignedChange = given.kind === "create" ? { kind: "create", environment: name.trim() } : given;
  const complete = change.kind !== "create" || change.environment !== "";
  const { title, text, runLabel } = changeText(change);

  const run = async () => {
    if (busy || !asks || !complete) return;
    setBusy(true);
    setError(undefined);
    try {
      onDone(await changeEnvironment(change), open.current);
    } catch (e) {
      const refused = isRefusal(e);
      const read = !refused || e.status === 409 ? await readOnce(readAgain) : false;
      const said = refused ? messageOf(e) : unclear(e, read);
      if (!open.current) return onLate(said);
      setAsks(refused);
      setError(said);
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run();
  };
  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {asks ? "Cancel" : "Close"}
          </Button>
          {asks && (
            <Button variant={change.kind === "create" ? "primary" : "danger"} busy={busy} disabled={!complete} onClick={() => void run()}>
              {runLabel}
            </Button>
          )}
        </>
      }
    >
      <p>{text}</p>
      {change.kind === "remove-secret" && usedBy.length > 0 && (
        <p>
          These broker commands of {safeText(change.environment)} use it and keep it until you remove them too: {usedBy.map(visibleLine).join(", ")}
        </p>
      )}
      {change.kind === "create" && (
        <form onSubmit={submit}>
          <TextField {...PLAIN} label="Name" value={name} hint="Lowercase letters, digits and hyphens, such as prod" onChange={(e) => setName(e.target.value)} />
        </form>
      )}
      <p className="small">
        Runs: <code>{complete ? changeCommand(change) : "…"}</code>
      </p>
      <Refused text={error} />
    </Dialog>
  );
}
