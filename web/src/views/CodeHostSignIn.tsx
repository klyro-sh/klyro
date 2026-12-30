import { useCallback, useEffect, useRef, useState } from "react";
import type { CodeHostSignIn as SignInAnswer } from "../../../src/codehost/sign-in-row";
import type { SignInState } from "../../../src/web/shared-runtime-status";
import { ErrorState, FactList, LoadingState } from "../components";
import { macPasskey } from "../signed-config";
import { settingHref } from "./settings/areas";
import { readCodeHostSignIn, variableOf } from "./settings/CodeHostSignIn";
import { NeedsPasskey, SignInRun, TerminalCommand } from "./SignInRun";
import "./runtime-sign-in.css";

const TARGET = { provider: "github" } as const;

/** What the page read as it loaded, the answer again after a sign-in ended and on "Check again". */
interface Known {
  readonly signIn: SignInAnswer;
  readonly passkey: boolean;
}

/**
 * Whether `gh` is signed in, which is what the terminal changes: `sessions` says so, while `state` with a variable is
 * about the variable. Without one, `cannot-say` means that GitHub gave no clear answer about the sign-in of `gh`.
 */
const stateOf = ({ sessions, uses, state }: SignInAnswer): SignInState => (sessions === "yes" && uses === "gh-cli" && state === "cannot-say" ? "unknown" : sessions);

/**
 * The page that signs `gh` in to GitHub in a terminal (SPEC.md "API", Sign-in terminal), on the localhost page alone.
 * Any link can open it, so nothing starts before the owner presses "Sign in" and signs.
 */
export function CodeHostSignIn() {
  const [known, setKnown] = useState<Known>();
  const [unread, setUnread] = useState<string>();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  const load = useCallback(async () => {
    setUnread(undefined);
    try {
      const [signIn, passkey] = await Promise.all([readCodeHostSignIn(), macPasskey()]);
      if (mounted.current) setKnown({ signIn, passkey });
    } catch (e) {
      if (mounted.current) setUnread((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (known === undefined) {
    return (
      <section className="view runtime-sign-in">
        <h1>Sign in to GitHub</h1>
        {unread === undefined ? <LoadingState /> : <ErrorState title="Could not read the sign-in to GitHub" message={unread} onRetry={() => void load()} />}
      </section>
    );
  }

  const { signIn, passkey } = known;
  const { command, installHint } = signIn;
  const readState = async () => {
    const answer = await readCodeHostSignIn();
    if (mounted.current) setKnown((now) => now && { ...now, signIn: answer });
    return stateOf(answer);
  };
  return (
    <section className="view runtime-sign-in">
      <h1>Sign in to GitHub</h1>
      <p>
        <a href={settingHref("providers.codeHost")}>Back to GitHub in Settings</a>
      </p>
      <FactList facts={factsOf(signIn)} />
      {installHint !== null && <p>To get it: {installHint}</p>}
      {command !== null && !passkey && (
        <p>
          <NeedsPasskey />
        </p>
      )}
      <SignInRun
        action={{ id: "code-host-sign-in", ...TARGET }}
        path="/api/admin/code-host-sign-in"
        body={TARGET}
        name={TARGET.provider}
        label="the sign-in to GitHub"
        canStart={command !== null && passkey}
        canCheck={command === null && (signIn.state === "cannot-say" || signIn.sessions === "unknown")}
        readState={readState}
      />
    </section>
  );
}

/** What Klyro says of the sign-in now, the account of the token it uses, and the command that repairs it. */
function factsOf(signIn: SignInAnswer) {
  const { sentence, account, command } = signIn;
  const variable = variableOf(signIn);
  return [
    { label: "Now", value: sentence },
    ...(account === null ? [] : [{ label: variable === undefined ? "Account" : `Account of ${variable}`, value: account }]),
    ...(command === null ? [] : [{ label: "In a terminal", value: <TerminalCommand command={command} /> }]),
  ];
}
