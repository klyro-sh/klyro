import { type FormEvent, useEffect, useRef, useState } from "react";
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

/** The two commands that make a code. A code of one is never sent as the other's: "identity" signs in, and on localhost registers the first passkey; "enroll" registers a device on the Tailscale page. */
type CodeKind = "identity" | "enroll";

/**
 * How far a registration that did not sign in came after the server took its code: the prompt gave nothing, the device
 * already holds a passkey for this page, the server's answer to the new passkey was a failure, or it is registered.
 */
type Stopped = "prompt" | "held" | "register" | "registered";

/** The error's title on the Tailscale page where "Not registered" would be wrong. */
const NOT_REGISTERED: Partial<Record<Stopped, string>> = { held: "Already registered", register: "The registration did not finish" };

/** What a browser throws when the device holds one of the passkeys the options exclude: those registered for this page. */
const alreadyHeld = (e: unknown) => e instanceof PromptError && e.cause instanceof Error && e.cause.name === "InvalidStateError";

const hasChallenge = (data: { challenge?: unknown }) => typeof data.challenge === "string";
const hasToken = (data: { token?: unknown }) => typeof data.token === "string";
const isRegistered = (data: Partial<Registered>) => data.registered === true;

/**
 * The sign-in screen (SPEC.md "Identity"). The localhost page has one passkey: the screen signs in with it, or registers
 * the first one. On the Tailscale page `passkey` says only that some device has one, so registering this device is
 * always offered beside signing in.
 */
export function SignIn({ remote, takeFocus }: { remote: boolean; takeFocus: boolean }) {
  const { view, unopened, ask, begin, finish } = useIdentity();
  const [codes, setCodes] = useState<Readonly<Record<CodeKind, string>>>({ identity: "", enroll: "" });
  const [codeOpen, setCodeOpen] = useState<"owner" | "server">();
  /** The owner chose to register this device, on the Tailscale page. */
  const [enrolling, setEnrolling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [stopped, setStopped] = useState<Stopped>();
  /** How far the registration that runs has come. */
  const reached = useRef<Stopped>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  // As the screen appears, and only then.
  useEffect(() => {
    if (takeFocus) heading.current?.focus();
  }, []);
  const passkey = view?.passkey === true;
  const registers = !passkey || (remote && enrolling);
  const kind: CodeKind = remote && registers ? "enroll" : "identity";
  const code = codes[kind];
  const setCode = (text: string) => setCodes((all) => ({ ...all, [kind]: text }));

  const attempt = async (run: () => Promise<string | undefined>) => {
    if (!begin()) return;
    setBusy(true);
    setError(undefined);
    setStopped(undefined);
    reached.current = undefined;
    let stored = false;
    try {
      if (!passkeysSupported()) setError(`Cannot sign in here: ${UNSUPPORTED}.`);
      else if (!storageWorks()) setError(NO_STORAGE);
      else {
        const token = await run();
        stored = token !== undefined && storeToken(token);
        if (token !== undefined && !stored) setError(NO_STORAGE);
      }
    } catch (e) {
      const pointer = remote && !registers && e instanceof PromptError ? " If this device has no passkey for this page yet, register this device." : "";
      setError(remote && registers && alreadyHeld(e) ? "This device already has a passkey for this page." : reason(e, remote) + pointer);
    }
    const came = reached.current;
    if (stored || came !== undefined) setCode("");
    if (stored || came === "registered") setEnrolling(false);
    if (!stored && came !== undefined) {
      setStopped(came);
      // The next sign-in may need a code. After a prompt that gave nothing there is none to sign in with on this device.
      if (!remote || came !== "prompt") setCodeOpen("server");
    }
    const read = finish(stored);
    // A stored token opens the page with this read; after a failure the owner may try again at once.
    if (stored) await read;
    setBusy(false);
  };

  /** On the Tailscale page an answer that is not Klyro's, such as a proxy's, counts as none. */
  const post = <T,>(path: string, body: unknown, expected: (data: Partial<T>) => boolean): Promise<T> => (remote ? apiOrNoAnswer<T>(path, body, expected) : api<T>(path, body));
  const typed = code.trim();
  const signIn = async () => {
    const assertion = await signWithPasskey(await post<{ challenge: string }>("/api/signin/options", {}, hasChallenge));
    try {
      return (await post<{ token: string }>("/api/signin", { assertion, ...(typed !== "" ? { code: typed } : {}) }, hasToken)).token;
    } catch (e) {
      // Only this text says that a code is what is missing; a device that is not let in gets a 403 too.
      if (e instanceof ApiError && e.status === 403 && e.message === NEEDS_CODE) setCodeOpen((open) => open ?? "server");
      throw e;
    }
  };
  const register = async () => {
    // The form stays while the attempt runs and after it fails, also when another device registers meanwhile.
    if (remote) setEnrolling(true);
    const options = await post<{ challenge: string }>("/api/passkey/options", typed !== "" ? { code: typed } : {}, hasChallenge);
    reached.current = "prompt";
    const response = await createPasskey(options).catch((e: unknown) => {
      if (alreadyHeld(e)) reached.current = "held";
      throw e;
    });
    reached.current = "register";
    const { token } = await post<Registered>("/api/passkey/register", { response }, isRegistered);
    reached.current = "registered";
    return token;
  };
  const type = (text: string) => {
    setCode(text);
    // What is typed stays in sight, also when the form changes under it.
    if (kind === "enroll") setEnrolling(true);
    else setCodeOpen((open) => open ?? "server");
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void attempt(registers ? register : signIn);
  };
  const show = (form: "enroll" | "sign-in") => {
    setEnrolling(form === "enroll");
    setError(undefined);
    setStopped(undefined);
    // The button that was pressed is gone; the enrollment form's field takes the focus itself.
    if (form === "sign-in") heading.current?.focus();
  };

  const showCode = registers || codeOpen !== undefined;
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
          {error !== undefined && <ErrorState title={!registers ? "Not signed in" : (remote && stopped !== undefined && NOT_REGISTERED[stopped]) || "Not registered"} message={<CommandText text={error} />} />}
          {stopped !== undefined && (
            <p role="status">
              <CommandText text={remote ? nextStep(stopped, passkey) : passkey ? "Your passkey is registered. Sign in with it." : "That code is used up. Get a new one before you try again."} />
            </p>
          )}
          <Card title={!registers ? "Use your passkey" : remote ? "Register this device" : "Register a passkey"}>
            <form onSubmit={submit}>
              {registers && <p>Enter a one-time code to register a passkey for this page{remote ? " on this device" : ""}. It signs you in too.</p>}
              {showCode && (
                <>
                  <TextField
                    key={kind}
                    label={kind === "enroll" ? "Enrollment code" : "One-time code"}
                    value={code}
                    onChange={(e) => type(e.target.value)}
                    maxLength={40}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    autoFocus={kind === "enroll" ? enrolling : codeOpen === "owner"}
                  />
                  <p className="muted small">
                    {kind === "enroll" ? (
                      <>
                        Get a code with <code>klyro remote enroll</code>, in a terminal on Klyro's machine outside Klyro sessions, or in Settings, Access on the localhost page there.
                      </>
                    ) : (
                      <>
                        Get a code with <code>klyro identity code</code>, in a terminal on {remote ? "Klyro's machine" : "this Mac"} outside Klyro sessions.
                      </>
                    )}
                  </p>
                </>
              )}
              <p className="inline">
                <Button type="submit" busy={busy}>
                  {registers ? "Register a passkey" : "Sign in with your passkey"}
                </Button>
                {!showCode && (
                  <Button variant="secondary" onClick={() => setCodeOpen("owner")}>
                    Enter a code
                  </Button>
                )}
                {remote && passkey && (
                  <Button variant="secondary" disabled={busy} onClick={() => show(registers ? "sign-in" : "enroll")}>
                    {registers ? "Back to sign in" : "Register this device"}
                  </Button>
                )}
              </p>
            </form>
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
