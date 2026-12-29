import { type FormEvent, useEffect, useRef, useState } from "react";
import type { EnvironmentsView, UnsignedChange } from "../../../../src/web/shared-environments";
import { CommandText } from "../../command-text";
import { Badge, Button, Dialog, FactList, TextField } from "../../components";
import { PromptError, signWithPasskey } from "../../passkey";
import { safeText } from "../../../../src/text";
import { type Asked, askChallenge, type Challenge, changeCommand, changeEnvironment, changeText, isRefusal, messageOf, signedFields, signedHosts, signEnvironment, signTitle, sinceOpened, unclear } from "./words";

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

function Refused({ text }: { text: string | undefined }) {
  if (text === undefined) return null;
  return (
    <p className="status error" role="alert">
      <CommandText text={text} />
    </p>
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
  const hosts = signedHosts(challenge);
  const facts = signedFields(challenge).map(({ label, now, was }) => ({
    label,
    value:
      was === undefined ? (
        now
      ) : (
        <>
          {now} <span className="muted environments-was">was: {was}</span>
        </>
      ),
  }));
  if (hosts !== undefined) {
    facts.splice(2, 0, {
      label: "Hosts",
      value: (
        <ul className="environments-hosts">
          {hosts.map(({ host, change }) => (
            <li key={`${change ?? ""} ${host}`}>
              {change === "removed" ? <del>{host}</del> : host} {change !== undefined && <Badge tone={change === "added" ? "warn" : "neutral"}>{change}</Badge>}
            </li>
          ))}
        </ul>
      ),
    });
  }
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
      <p>Your passkey signs exactly this:</p>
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

/** Asks once for a change that needs no signature, with what workers lose and the command that does the same. A new environment also asks for its name. */
export function ChangeDialog({ change: given, readAgain, onClose, onDone, onLate }: DialogEnds & { change: UnsignedChange }) {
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
      {change.kind === "create" && (
        <form onSubmit={submit}>
          <TextField label="Name" value={name} autoComplete="off" autoCapitalize="none" spellCheck={false} hint="Lowercase letters, digits and hyphens, such as prod" onChange={(e) => setName(e.target.value)} />
        </form>
      )}
      <p className="small">
        Runs: <code>{complete ? changeCommand(change) : "…"}</code>
      </p>
      <Refused text={error} />
    </Dialog>
  );
}
