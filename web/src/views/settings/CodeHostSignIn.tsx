import { useCallback, useEffect, useRef, useState } from "react";
import type { CodeHostSignIn, CodeHostView } from "../../../../src/codehost/sign-in-row";
import { useActions } from "../../action-dialog";
import { api } from "../../api";
import { Button } from "../../components";
import { CODE_HOST_SIGN_IN_PATH } from "../../places";
import { ActionRow } from "./ActionRow";
import { OnMac } from "./on-mac";
import type { Line } from "./SettingRow";

const ROW = { name: "GitHub sign-in", about: "GitHub sign-in", sentence: "Whether Klyro and its sessions can use GitHub." } as const;

/** Asks the server about the sign-in to GitHub, which asks `gh` and GitHub anew each time. */
export async function readCodeHostSignIn(): Promise<CodeHostSignIn> {
  const view = await api<Partial<CodeHostView> | null>("/api/admin/code-host");
  if (typeof view?.signIn?.sentence !== "string") throw new Error("the answer was not Klyro's");
  return view.signIn;
}

/** The variable Klyro's own token comes from: an account in the answer is then the variable's, never that of `gh`. */
export const variableOf = ({ uses }: CodeHostSignIn): string | undefined => (uses === null || uses === "gh-cli" ? undefined : uses);

/**
 * The sign-in to GitHub: what Klyro and its sessions use, and for one that can be repaired the link to the page that
 * does it. Read when General comes to show (`shown`) and on "Check again", never on a timer: each read asks GitHub.
 */
export function CodeHostSignInRow({ shown }: { shown: boolean }) {
  const { remote } = useActions();
  const [signIn, setSignIn] = useState<CodeHostSignIn>();
  const [unread, setUnread] = useState<string>();
  const [busy, setBusy] = useState(false);
  /** The newest read: an older one's answer changes nothing. */
  const newest = useRef(0);

  const read = useCallback(async () => {
    const mine = ++newest.current;
    setBusy(true);
    setUnread(undefined);
    try {
      const answer = await readCodeHostSignIn();
      if (mine === newest.current) setSignIn(answer);
    } catch (e) {
      if (mine === newest.current) setUnread((e as Error).message);
    } finally {
      if (mine === newest.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    if (shown) void read();
  }, [shown, read]);
  // An answer that comes after the page is gone sets nothing.
  useEffect(() => () => void newest.current++, []);

  const lines: Line[] = [
    ...(signIn !== undefined ? answerLines(signIn) : unread === undefined ? [{ key: "checking", text: "Checking" }] : []),
    ...(unread !== undefined ? [{ key: "unread", text: `Could not read the sign-in to GitHub: ${unread}`, error: true }] : []),
  ];
  const command = signIn?.command ?? null;
  return (
    <ActionRow
      {...ROW}
      lines={lines}
      action={(describedBy) => (
        <Button variant="secondary" aria-describedby={describedBy} busy={busy} onClick={() => void read()}>
          Check again
        </Button>
      )}
      under={command === null ? undefined : () => (remote ? <OnMac /> : <Repair command={command} />)}
    />
  );
}

function answerLines(signIn: CodeHostSignIn): Line[] {
  const { sentence, account, installHint } = signIn;
  const variable = variableOf(signIn);
  return [
    { key: "state", text: sentence },
    ...(account === null ? [] : [{ key: "account", text: variable === undefined ? `Signed in as ${account}.` : `${variable} is signed in as ${account}.` }]),
    ...(installHint === null ? [] : [{ key: "hint", text: `To get it: ${installHint}` }]),
  ];
}

/** The page that signs in, and the command that does the same. */
function Repair({ command }: { command: string }) {
  // A plain link: the page needs a policy it gets only when it is loaded, and the browser asks first when a change is unsaved.
  return (
    <div className="pending setting-sign-in">
      <a href={CODE_HOST_SIGN_IN_PATH} aria-label="Sign in to GitHub">
        Sign in
      </a>
      <code>{command}</code>
    </div>
  );
}
