import { type FormEvent, useEffect, useRef, useState } from "react";
import { ApiError, api } from "../api";
import { Button, Card, ErrorState, TextField } from "../components";
import { useIdentity } from "../identity";
import { PromptError, passkeysSupported, registerPasskey, signWithPasskey, UNSUPPORTED } from "../passkey";
import { storageWorks, storeToken } from "../session";

const NO_STORAGE = "This browser does not let the page store anything, so a sign-in cannot be kept. Allow storage for this page, or leave private browsing, then try again.";

/** Why an attempt failed, in the owner's words: the server's own text, the prompt, or a server that did not answer. */
function reason(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof PromptError) return e.dismissed ? "The passkey prompt was cancelled or timed out. Try again." : `The passkey prompt failed: ${e.message}. Try again.`;
  return "Klyro's server cannot be reached. Check that klyro inbox serve runs, then try again.";
}

/** The sign-in screen of the localhost page: with the passkey, or registering the first one with a code (SPEC.md "Identity"). */
export function SignIn({ takeFocus }: { takeFocus: boolean }) {
  const { view, unopened, ask, begin, finish } = useIdentity();
  const [code, setCode] = useState("");
  const [codeOpen, setCodeOpen] = useState<"owner" | "server">();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** The server took the code of the last attempt, and the attempt did not sign in. */
  const [spent, setSpent] = useState(false);
  /** Whether the server took the code of the attempt that runs. */
  const taken = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  // As the screen appears, and only then.
  useEffect(() => {
    if (takeFocus) heading.current?.focus();
  }, []);
  const passkey = view?.passkey === true;

  const attempt = async (run: () => Promise<string | undefined>) => {
    if (!begin()) return;
    setBusy(true);
    setError(undefined);
    setSpent(false);
    taken.current = false;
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
      setError(reason(e));
    }
    if (stored || taken.current) setCode("");
    if (!stored && taken.current) {
      setCodeOpen("server");
      setSpent(true);
    }
    const read = finish(stored);
    // A stored token opens the page with this read; after a failure the owner may try again at once.
    if (stored) await read;
    setBusy(false);
  };

  const typed = code.trim();
  const signIn = async () => {
    const assertion = await signWithPasskey(await api("/api/signin/options", {}));
    try {
      return (await api<{ token: string }>("/api/signin", { assertion, ...(typed !== "" ? { code: typed } : {}) })).token;
    } catch (e) {
      // Only the server's text says whether a code is what is missing.
      if (e instanceof ApiError && e.status === 403) setCodeOpen((open) => open ?? "server");
      throw e;
    }
  };
  const register = async () => {
    const onOptions = () => {
      taken.current = true;
    };
    return (await registerPasskey({ code: typed !== "" ? typed : undefined, onOptions })).token;
  };
  const type = (text: string) => {
    setCode(text);
    // What is typed stays in sight, also when the form changes under it.
    setCodeOpen((open) => open ?? "server");
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void attempt(passkey ? signIn : register);
  };

  const showCode = !passkey || codeOpen !== undefined;
  return (
    <section className="view">
      <h1 ref={heading} tabIndex={-1}>
        Sign in to Klyro
      </h1>
      {view?.warning !== undefined && <p className="notice">{view.warning}</p>}
      {unopened?.kind === "unread" ? (
        <ErrorState title="Signed in, but the page could not be loaded" message={`The sign-in worked. Reading the page's state failed: ${unopened.error}`} onRetry={ask} />
      ) : (
        <>
          {unopened?.kind === "refused" && error === undefined && <ErrorState title="Not signed in" message="The sign-in did not hold. Try again." />}
          {error !== undefined && <ErrorState title={passkey ? "Not signed in" : "Not registered"} message={error} />}
          {spent && <p role="status">{passkey ? "Your passkey is registered. Sign in with it." : "That code is used up. Get a new one before you try again."}</p>}
          <Card title={passkey ? "Use your passkey" : "Register a passkey"}>
            <form onSubmit={submit}>
              {!passkey && <p>Enter a one-time code to register a passkey for this page. It signs you in too.</p>}
              {showCode && (
                <>
                  <TextField label="One-time code" value={code} onChange={(e) => type(e.target.value)} maxLength={40} autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus={codeOpen === "owner"} />
                  <p className="muted small">
                    Get a code with <code>klyro identity code</code>, in a terminal on this Mac outside Klyro sessions.
                  </p>
                </>
              )}
              <p className="inline">
                <Button type="submit" busy={busy}>
                  {passkey ? "Sign in with your passkey" : "Register a passkey"}
                </Button>
                {!showCode && (
                  <Button variant="secondary" onClick={() => setCodeOpen("owner")}>
                    Enter a code
                  </Button>
                )}
              </p>
            </form>
          </Card>
        </>
      )}
      {view !== undefined && <p className="muted small">{view.recovery}</p>}
    </section>
  );
}
