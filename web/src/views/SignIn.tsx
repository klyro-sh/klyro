import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { NEEDS_CODE } from "../../../src/web/shared-admin";
import { ApiError, api, apiOrNoAnswer } from "../api";
import { CommandText } from "../command-text";
import { Button, Card, ErrorState, TextField } from "../components";
import { useIdentity } from "../identity";
import { createPasskey, PromptError, passkeysSupported, type Registered, signWithPasskey, UNSUPPORTED } from "../passkey";
import { storageWorks, storeToken } from "../session";

const NO_STORAGE = "This browser does not let the page store anything, so a sign-in cannot be kept. Allow storage for this page, or leave private browsing, then try again.";

/** What the Tailscale page says when nothing of Klyro's answered: the device may be offline, or Klyro's machine may be. */
export const NO_ANSWER = "Klyro did not answer. Check this device's connection and Tailscale, and that Klyro's machine is on and klyro inbox serve runs there, then try again.";

/** Why an attempt failed, in the owner's words: the server's own text, the prompt, or a server that did not answer. */
function reason(e: unknown, remote: boolean): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof PromptError) return e.dismissed ? "The passkey prompt was cancelled or timed out. Try again." : `The passkey prompt failed: ${e.message}. Try again.`;
  return remote ? NO_ANSWER : "Klyro's server cannot be reached. Check that klyro inbox serve runs, then try again.";
}

/**
 * How far a registration that did not sign in came after the server took its code: the prompt gave nothing, the device
 * already holds a passkey for this page, the server's answer to the new passkey was a failure, or it is registered.
 */
type Stopped = "prompt" | "held" | "register" | "registered";

/** What a browser throws when the device holds one of the passkeys the options exclude: those registered for this page. */
const alreadyHeld = (e: unknown) => e instanceof PromptError && e.cause instanceof Error && e.cause.name === "InvalidStateError";

const hasChallenge = (data: { challenge?: unknown }) => typeof data.challenge === "string";
const hasToken = (data: { token?: unknown }) => typeof data.token === "string";
const isRegistered = (data: Partial<Registered>) => data.registered === true;

/** On the Tailscale page an answer that is not Klyro's, such as a proxy's, counts as none. */
const post = <T,>(remote: boolean, path: string, body: unknown, expected: (data: Partial<T>) => boolean): Promise<T> =>
  remote ? apiOrNoAnswer<T>(path, body, expected) : api<T>(path, body);

/** Registers this device's passkey. `reach` hears how far it came, first once the server has taken the code. */
async function register(remote: boolean, code: string, reach: (now: Stopped) => void): Promise<string | undefined> {
  const options = await post<{ challenge: string }>(remote, "/api/passkey/options", code !== "" ? { code } : {}, hasChallenge);
  reach("prompt");
  const response = await createPasskey(options).catch((e: unknown) => {
    if (alreadyHeld(e)) reach("held");
    throw e;
  });
  reach("register");
  const { token } = await post<Registered>(remote, "/api/passkey/register", { response }, isRegistered);
  reach("registered");
  return token;
}

/** What the screen is for now: signing in, the localhost page's first registration, or registering a device on the Tailscale page. */
export type Purpose = "sign-in" | "first" | "enroll";

/** The one place that picks the screen's words. `passkey` says that some device has one for this page, never that it is this one. */
export function wording(purpose: Purpose, remote: boolean, passkey: boolean, stopped: Stopped | undefined): { card: string; errorTitle: string; status: string | undefined } {
  const status = stopped === undefined ? undefined : remote ? nextStep(stopped, passkey) : passkey ? "Your passkey is registered. Sign in with it." : "That code is used up. Get a new one before you try again.";
  if (purpose === "sign-in") return { card: "Use your passkey", errorTitle: "Not signed in", status };
  if (purpose === "first") return { card: "Register a passkey", errorTitle: "Not registered", status };
  const errorTitle = stopped === "held" ? "Already registered" : stopped === "register" ? "The registration did not finish" : "Not registered";
  return { card: "Register this device", errorTitle, status };
}

type Ended = (came: Stopped | undefined, stored: boolean) => void;

/** One attempt at a time, and what came of the last one. */
function useAttempt() {
  const { begin, finish } = useIdentity();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [stopped, setStopped] = useState<Stopped>();

  /** `run` answers a session token; `ended` hears how far a registration came and whether it signed in, before the page is read again. */
  const attempt = async (run: (reach: (now: Stopped) => void) => Promise<string | undefined>, why: (e: unknown) => string, ended: Ended) => {
    if (!begin()) return;
    setBusy(true);
    setError(undefined);
    setStopped(undefined);
    let came: Stopped | undefined;
    let stored = false;
    try {
      if (!passkeysSupported()) setError(`Cannot sign in here: ${UNSUPPORTED}.`);
      else if (!storageWorks()) setError(NO_STORAGE);
      else {
        const token = await run((now) => {
          came = now;
        });
        stored = token !== undefined && storeToken(token);
        if (token !== undefined && !stored) setError(NO_STORAGE);
      }
    } catch (e) {
      setError(why(e));
    }
    if (!stored) setStopped(came);
    ended(came, stored);
    const read = finish(stored);
    // A stored token opens the page with this read; after a failure the owner may try again at once.
    if (stored) await read;
    setBusy(false);
  };
  const clear = () => {
    setError(undefined);
    setStopped(undefined);
  };
  return { busy, error, stopped, attempt, clear };
}
type Attempt = ReturnType<typeof useAttempt>;

const RegisterIntro = ({ where = "" }: { where?: string }) => <p>Enter a one-time code to register a passkey for this page{where}. It signs you in too.</p>;

/** The field for a one-time code, and below it where to get one. */
function CodeField({ label, code, onType, autoFocus, children }: { label: string; code: string; onType: (text: string) => void; autoFocus: boolean; children: ReactNode }) {
  return (
    <>
      <TextField label={label} value={code} onChange={(e) => onType(e.target.value)} maxLength={40} autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus={autoFocus} />
      <p className="muted small">{children}</p>
    </>
  );
}

/** What is typed in one form. Each form gets only its own, so a code never goes to the other's route. */
type Code = readonly [string, (text: string) => void];
type CodeOpen = "owner" | "server" | undefined;

/** Signs in, or on the localhost page registers the first passkey. Its code is one of `klyro identity code`. */
function PasskeyForm({ own, remote, first, tries, codeOpen, openCode, onEnroll }: { own: Code; remote: boolean; first: boolean; tries: Attempt; codeOpen: CodeOpen; openCode: (by: "owner" | "server") => void; onEnroll: () => void }) {
  const [code, setCode] = own;
  const typed = code.trim();

  const signIn = async () => {
    const assertion = await signWithPasskey(await post<{ challenge: string }>(remote, "/api/signin/options", {}, hasChallenge));
    try {
      const { token } = await post<{ token: string }>(remote, "/api/signin", { assertion, ...(typed !== "" ? { code: typed } : {}) }, hasToken);
      setCode("");
      return token;
    } catch (e) {
      // Only this text says that a code is what is missing; a device that is not let in gets a 403 too.
      if (e instanceof ApiError && e.status === 403 && e.message === NEEDS_CODE) openCode("server");
      throw e;
    }
  };
  const why = (e: unknown) => reason(e, remote) + (remote && e instanceof PromptError ? " If this device has no passkey for this page yet, register this device." : "");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void tries.attempt(first ? (reach) => register(remote, typed, reach) : signIn, why, (came, stored) => {
      if (came === undefined) return;
      setCode("");
      // The next sign-in may need a code.
      if (!stored) openCode("server");
    });
  };

  const showCode = first || codeOpen !== undefined;
  return (
    <form onSubmit={submit}>
      {first && <RegisterIntro />}
      {showCode && (
        <CodeField
          label="One-time code"
          code={code}
          onType={(text) => {
            setCode(text);
            // What is typed stays in sight, also when a passkey is registered meanwhile.
            openCode("server");
          }}
          autoFocus={codeOpen === "owner"}
        >
          Get a code with <code>klyro identity code</code>, in a terminal on {remote ? "Klyro's machine" : "this Mac"} outside Klyro sessions.
        </CodeField>
      )}
      <p className="inline">
        <Button type="submit" busy={tries.busy}>
          {first ? "Register a passkey" : "Sign in with your passkey"}
        </Button>
        {!showCode && (
          <Button variant="secondary" onClick={() => openCode("owner")}>
            Enter a code
          </Button>
        )}
        {remote && (
          <Button variant="secondary" disabled={tries.busy} onClick={onEnroll}>
            Register this device
          </Button>
        )}
      </p>
    </form>
  );
}

/** Registers this device on the Tailscale page. Its code is one of `klyro remote enroll`, and goes nowhere else. */
function EnrollForm({ own, tries, chosen, onUse, onEnd, onBack }: { own: Code; tries: Attempt; chosen: boolean; onUse: () => void; onEnd: Ended; onBack: (() => void) | undefined }) {
  const [code, setCode] = own;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onUse();
    void tries.attempt(
      (reach) => register(true, code.trim(), reach),
      (e) => (alreadyHeld(e) ? "This device already has a passkey for this page." : reason(e, true)),
      (came, stored) => {
        if (came !== undefined) setCode("");
        onEnd(came, stored);
      },
    );
  };
  return (
    <form onSubmit={submit}>
      <RegisterIntro where=" on this device" />
      <CodeField
        label="Enrollment code"
        code={code}
        onType={(text) => {
          setCode(text);
          onUse();
        }}
        autoFocus={chosen}
      >
        Get a code with <code>klyro remote enroll</code>, in a terminal on Klyro's machine outside Klyro sessions, or in Settings, Access on the localhost page there.
      </CodeField>
      <p className="inline">
        <Button type="submit" busy={tries.busy}>
          Register a passkey
        </Button>
        {onBack !== undefined && (
          <Button variant="secondary" disabled={tries.busy} onClick={onBack}>
            Back to sign in
          </Button>
        )}
      </p>
    </form>
  );
}

/**
 * The sign-in screen (SPEC.md "Identity"). The localhost page has one passkey: the screen signs in with it, or registers
 * the first one. On the Tailscale page `passkey` says only that some device has one, so registering this device is
 * always offered beside signing in.
 */
export function SignIn({ remote, takeFocus }: { remote: boolean; takeFocus: boolean }) {
  const { view, unopened, ask } = useIdentity();
  const tries = useAttempt();
  const { error, stopped } = tries;
  const identityCode = useState("");
  const enrollCode = useState("");
  const [codeOpen, setCodeOpen] = useState<CodeOpen>();
  /** The owner uses the enrollment form: it stays, also when another device registers meanwhile. */
  const [enrolling, setEnrolling] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  // As the screen appears, and only then.
  useEffect(() => {
    if (takeFocus) heading.current?.focus();
  }, []);
  const passkey = view?.passkey === true;
  const purpose: Purpose = remote ? (!passkey || enrolling ? "enroll" : "sign-in") : passkey ? "sign-in" : "first";
  const words = wording(purpose, remote, passkey, stopped);

  const back = () => {
    setEnrolling(false);
    tries.clear();
    // The button that was pressed is gone; the enrollment form's field takes the focus itself.
    heading.current?.focus();
  };
  const enrolled: Ended = (came, stored) => {
    if (came === "registered") setEnrolling(false);
    // The next sign-in may need a code. After a prompt that gave nothing there is none to sign in with on this device.
    if (!stored && came !== undefined && came !== "prompt") setCodeOpen("server");
  };

  return (
    <section className="view">
      <h1 ref={heading} tabIndex={-1}>
        Sign in to Klyro
      </h1>
      {unopened?.kind === "unread" ? (
        <ErrorState title="Signed in, but the page could not be loaded" message={`The sign-in worked. Reading the page's state failed: ${unopened.error}`} onRetry={ask} />
      ) : (
        <>
          {unopened?.kind === "refused" && error === undefined && <ErrorState title="Not signed in" message="The sign-in did not hold. Try again." />}
          {error !== undefined && <ErrorState title={words.errorTitle} message={<CommandText text={error} />} />}
          {words.status !== undefined && (
            <p role="status">
              <CommandText text={words.status} />
            </p>
          )}
          <Card title={words.card}>
            {purpose === "enroll" ? (
              <EnrollForm own={enrollCode} tries={tries} chosen={enrolling} onUse={() => setEnrolling(true)} onEnd={enrolled} onBack={passkey ? back : undefined} />
            ) : (
              <PasskeyForm
                own={identityCode}
                remote={remote}
                first={purpose === "first"}
                tries={tries}
                codeOpen={codeOpen}
                openCode={setCodeOpen}
                onEnroll={() => {
                  setEnrolling(true);
                  tries.clear();
                }}
              />
            )}
          </Card>
        </>
      )}
      {view !== undefined && (
        <p className="muted small">
          <CommandText text={view.recovery} />
        </p>
      )}
    </section>
  );
}

/** What to do on the Tailscale page after a registration whose code is used up. `passkey` says that some device has one, never that it is this one. */
function nextStep(stopped: Stopped, passkey: boolean): string {
  const again = "get a new enrollment code with `klyro remote enroll` and register again";
  if (stopped === "registered") return "This device's passkey is registered. Sign in with it.";
  if (stopped === "prompt") return `This device is not registered, and that code is used up. To try again, ${again}.`;
  if (stopped === "held") return "That code is used up, and no new one is needed. Go back and sign in with the passkey this device has; if a code is asked for, get it with `klyro identity code`.";
  // The answer that says so may be older than the registration, so this device may be registered all the same.
  if (!passkey) return `That code is used up. This device may be registered: reload the page, and if it offers to sign in, do so with a code from \`klyro identity code\`. If it does not, ${again}.`;
  return `That code is used up. This device may be registered: go back and sign in with a code from \`klyro identity code\`. If that fails, ${again}.`;
}
