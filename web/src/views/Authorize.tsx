import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { APP_REDIRECT_URI, type OAuthClientKind, type OAuthRequestView, type OAuthScopeName } from "../../../src/web/shared";
import { ApiError, ago, apiOrNoAnswer, NoAnswerError } from "../api";
import { CommandText } from "../command-text";
import { Button, Card, ErrorState, LoadingState } from "../components";
import { useIdentity } from "../identity";
import { PromptError, passkeysSupported, signWithPasskey, UNSUPPORTED } from "../passkey";
import { storedToken } from "../session";
import { NO_ANSWER } from "./SignIn";
import "./authorize.css";

/** How long a button that answers is off after it appears and after the page comes back, so a click meant for something else does nothing. */
const HOLD_MS = 1_000;

/** How long a code counts (CODE_MS in src/web/oauth.ts): after it, the address that holds one opens nothing useful. */
const CODE_MS = 60_000;

const NOT_REACHED = "Klyro's server cannot be reached. Check that klyro inbox serve runs, then try again.";
const REFUSED = "Klyro refused the request, and it is not clear that a sign-in is needed. Check that klyro inbox serve runs on Klyro's machine, then try again.";
const START_AGAIN = "Start again in the client.";
const START_AGAIN_IN_APP = "Start again in the app.";

const SCOPES: Readonly<Record<OAuthScopeName, string>> = {
  read: "Read your tracks, your tickets with their briefs, and your decisions.",
  records: "Add findings and friction entries.",
};
/** What `read` gives the app: the API's read routes, which show more than the MCP tools. */
const APP_SCOPES: Readonly<Record<OAuthScopeName, string>> = {
  ...SCOPES,
  read: "Read your tracks and tickets, what shipped, your decisions, your settings and Klyro's updates, and your sessions with everything on their screens.",
};

const isText = (value: unknown): value is string => typeof value === "string";
const isScopes = (value: unknown): value is OAuthScopeName[] => Array.isArray(value) && value.every((s) => isText(s) && Object.hasOwn(SCOPES, s));

/** Whether an answer is an authorization request, whole. By hand, since the server's zod schema is not for the browser; Authorize.test.tsx holds it to that schema's fields. */
function isRequest(data: Partial<OAuthRequestView>): boolean {
  const { kind, client, redirectUri, redirectHost, loopback, scopes, needsSignature } = data;
  if ((kind !== "app" && kind !== "mcp") || typeof client !== "object" || client === null) return false;
  const { id, name, registeredAt, redirectUris } = client;
  const known = isText(id) && (name === undefined || isText(name)) && isText(registeredAt) && Array.isArray(redirectUris) && redirectUris.every(isText) && isScopes(client.scopes);
  return known && isText(redirectUri) && isText(redirectHost) && typeof loopback === "boolean" && isScopes(scopes) && typeof needsSignature === "boolean";
}
const hasChallenge = (data: { challenge?: unknown }) => isText(data.challenge);
const hasRedirect = (data: { redirect?: unknown }) => isText(data.redirect);

/** What shows nothing, or only a gap: default-ignorable, format and control characters, every space but the plain one, and letters and symbols drawn blank. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\p{Zs}\u2800\u{16FE4}\u{1D159}\u{13441}\u{13442}]/gu;

/** The client's name with each unseen character as its code point, written as the server writes those it escapes; undefined when nothing of it is visible. */
function shownName(name: string | undefined): string | undefined {
  if (name === undefined || name.replace(UNSEEN, "").trim() === "") return undefined;
  return name.replace(UNSEEN, (char) => {
    if (char === " ") return char;
    const code = (char.codePointAt(0) ?? 0).toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
  });
}

const LOOPBACK: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/**
 * Whether the page may open `redirect`: the address on the screen as text, with parameters added. For the app that is
 * the app's own address and no other. For any other client it is over https or on this device, with no user info, and
 * not Klyro's own page. That one has three names on localhost.
 */
function mayOpen(redirect: string, { kind, redirectUri: shown }: OAuthRequestView): boolean {
  if (kind === "app") return shown === APP_REDIRECT_URI && redirect.startsWith(`${shown}?`);
  if (!redirect.startsWith(`${shown}${shown.includes("?") ? "&" : "?"}`) || !URL.canParse(redirect)) return false;
  const { protocol, hostname, port, origin, username, password } = new URL(redirect);
  if (username !== "" || password !== "" || origin === location.origin) return false;
  const local = LOOPBACK.includes(hostname);
  if (local && LOOPBACK.includes(location.hostname) && port === location.port) return false;
  return protocol === "https:" || (protocol === "http:" && local);
}

/** The sign-in this attempt began with is no longer the stored one. */
class SignInChanged extends Error {}

/** A failure beside the request. `reading` when it is the read of the request that failed. */
interface Notice {
  readonly title: string;
  readonly message: string;
  readonly reading?: boolean;
}

type Stage =
  /** `/api/identity` is read; then the request is, or the page says that it was refused. */
  | { readonly kind: "checking"; readonly then: "reading" | "refused" }
  /** `again` for a read that follows a failure: when it fails too, the owner decides when to try. */
  | { readonly kind: "reading"; readonly again: boolean }
  | { readonly kind: "asking"; readonly request: OAuthRequestView; readonly turn: number }
  | { readonly kind: "stopped" | "failed"; readonly message: string }
  /** `back` is the address that opens on a click; for the app it is there after Approve too. */
  | { readonly kind: "answered"; readonly client: OAuthClientKind; readonly approved: boolean; readonly host: string; readonly goes: "now" | "on-click" | "nowhere"; readonly back?: string };

function headingOf(stage: Stage): string {
  switch (stage.kind) {
    case "checking":
    case "reading":
      return "Access to Klyro";
    case "asking":
      return stage.request.kind === "app" ? "A client that uses the Klyro app's address asks for access to Klyro" : "An MCP client asks for access to Klyro";
    case "stopped":
    case "failed":
      return "This request cannot be answered";
    case "answered":
      return stage.approved ? "Access was approved" : "Access was denied";
  }
}

/** The screen around each state: its heading, and what follows it. */
function Frame({ heading, title, children }: { heading: RefObject<HTMLHeadingElement | null>; title: string; children: ReactNode }) {
  return (
    <section className="view authorize">
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {children}
    </section>
  );
}

/**
 * The page an OAuth client sends the owner to (SPEC.md "Web UI"): it shows what the client asks for and where the
 * answer goes, and sends the owner's answer. It mounts only while no sign-in is needed.
 */
export function Authorize({ remote, takeFocus }: { remote: boolean; takeFocus: boolean }) {
  const { view } = useIdentity();
  // Only the first screen may appear without one that it replaces.
  const replaces = useRef(takeFocus);
  useEffect(() => {
    replaces.current = true;
  }, []);
  if (view?.signIn === true) return <Request remote={remote} takeFocus={replaces.current} />;
  return <Blocked key={view === undefined ? "unknown" : "off"} off={view !== undefined} remote={remote} takeFocus={replaces.current} />;
}

/** No request can be read: sign-in is off, or nothing says whether it is on. */
function Blocked({ off, remote, takeFocus }: { off: boolean; remote: boolean; takeFocus: boolean }) {
  const { reread } = useIdentity();
  const [asking, setAsking] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const mounted = useMounted();
  useEffect(() => {
    if (takeFocus) heading.current?.focus();
  }, []);
  const retry = async () => {
    setAsking(true);
    heading.current?.focus();
    await reread();
    if (mounted.current) setAsking(false);
  };
  const text = off ? "A client can connect only with sign-in on. Turn it on with `klyro config set identity.signIn true`, in a terminal on Klyro's machine outside Klyro sessions, then try again." : unreached(remote);
  return (
    <Frame heading={heading} title="This request cannot be shown">
      {asking ? <LoadingState /> : <ErrorState title={off ? "Sign-in is off" : "Klyro cannot be reached"} message={<CommandText text={text} />} onRetry={() => void retry()} />}
    </Frame>
  );
}

const unreached = (remote: boolean) => (remote ? NO_ANSWER : NOT_REACHED);

/** Whether the component is on the page still, for what comes after a wait. */
function useMounted(): RefObject<boolean> {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  return mounted;
}

/** Reads the request, shows it, and sends one answer at a time. When it goes from the page, what runs sends nothing more. */
function Request({ remote, takeFocus }: { remote: boolean; takeFocus: boolean }) {
  const { reread } = useIdentity();
  // The signature covers this exact text, so every call carries the same.
  const [query] = useState(() => location.search);
  const [stage, setStage] = useState<Stage>({ kind: "reading", again: false });
  const [notice, setNotice] = useState<Notice>();
  /** What the running answer waits for. */
  const [doing, setDoing] = useState<string>();
  /** The attempts whose prompt gave nothing: each brings the buttons back anew. */
  const [prompts, setPrompts] = useState(0);
  const busy = useRef(false);
  const turns = useRef(0);
  const mounted = useMounted();
  const heading = useRef<HTMLHeadingElement>(null);
  /** The heading takes the focus as the screen replaces another: on opening only when told, later whenever what was pressed is gone. */
  const focuses = useRef(takeFocus);
  useEffect(() => {
    if (focuses.current) heading.current?.focus();
  }, [stage, prompts]);

  const reason = (e: unknown) => (e instanceof ApiError ? e.message : unreached(remote));

  /** Reads `/api/identity`, which brings the sign-in screen when one is needed, and then goes on. */
  const check = (then: "reading" | "refused") => {
    const checking: Stage = { kind: "checking", then };
    setStage(checking);
    void reread().then(() => {
      if (mounted.current) setStage((now) => (now !== checking ? now : then === "reading" ? { kind: "reading", again: false } : { kind: "failed", message: REFUSED }));
    });
  };
  /** What a refusal that ends the request shows; false for any other failure. */
  const ended = (e: unknown): boolean => {
    if (!(e instanceof ApiError) || (e.status !== 400 && e.status !== 401)) return false;
    setNotice(undefined);
    if (e.status === 401) check("refused");
    else setStage({ kind: "stopped", message: e.message });
    return true;
  };

  useEffect(() => {
    if (stage.kind !== "reading") return;
    let live = true;
    apiOrNoAnswer<OAuthRequestView>("/api/oauth/request", { query }, isRequest).then(
      (request) => {
        if (live) setStage({ kind: "asking", request, turn: ++turns.current });
      },
      (e: unknown) => {
        if (!live || ended(e)) return;
        if (stage.again) {
          setNotice((now) => (now?.reading === true ? undefined : now));
          setStage({ kind: "failed", message: reason(e) });
        } else {
          setNotice({ title: "The request could not be read at first", message: reason(e), reading: true });
          setStage({ kind: "reading", again: true });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [stage]);

  const retry = () => {
    focuses.current = true;
    setNotice(undefined);
    check("reading");
  };

  const leave = (approved: boolean, request: OAuthRequestView, redirect: string) => {
    const { kind: client, redirectHost: host, loopback } = request;
    const answered = { kind: "answered", client, approved, host } as const;
    if (!mayOpen(redirect, request)) return setStage({ ...answered, goes: "nowhere" });
    if (!approved && (client === "app" || !loopback)) return setStage({ ...answered, goes: "on-click", back: redirect });
    if (client === "app") {
      setStage({ ...answered, goes: "now", back: redirect });
      return openApp(redirect);
    }
    setStage({ ...answered, goes: "now" });
    location.replace(redirect);
  };

  const failed = (approve: boolean, e: unknown) => {
    const title = approve ? "Not approved" : "Not denied";
    const sent = e instanceof ApiError || e instanceof NoAnswerError || e instanceof SignInChanged;
    if (!sent) {
      // What a browser extension throws may be no Error, or have no message.
      const detail = e instanceof Error ? e.message : String(e);
      const why = e instanceof PromptError && e.dismissed ? "The passkey prompt was cancelled or timed out." : `The passkey could not be used${detail === "" ? "" : `: ${detail}`}.`;
      setNotice({ title, message: `${why} Nothing was approved.` });
      return setPrompts((n) => n + 1);
    }
    if (ended(e)) return;
    if (e instanceof SignInChanged) {
      setNotice({ title: "The sign-in changed", message: "This browser's sign-in changed while the answer ran, so the page did not go on. Check the request and answer again." });
      return check("reading");
    }
    // Without an answer nobody knows whether the server took it; a code it made leads nowhere and ends within a minute.
    setNotice(e instanceof ApiError ? { title, message: e.message } : { title: "No answer from Klyro", message: `${reason(e)} The client got nothing.` });
    setStage({ kind: "reading", again: true });
  };

  const answer = async (approve: boolean, request: OAuthRequestView) => {
    if (busy.current) return;
    busy.current = true;
    focuses.current = true;
    setNotice(undefined);
    setDoing("Sending your answer…");
    const token = storedToken();
    /** Whether the attempt may go on after a wait. */
    const goesOn = () => {
      if (mounted.current && storedToken() !== token) throw new SignInChanged();
      return mounted.current;
    };
    try {
      let assertion: unknown;
      if (approve && request.needsSignature) {
        if (!passkeysSupported()) throw new Error(UNSUPPORTED);
        const options = await apiOrNoAnswer<{ challenge: string }>("/api/oauth/challenge", { query }, hasChallenge);
        if (!goesOn()) return;
        setDoing("Waiting for your passkey…");
        assertion = await signWithPasskey(options);
        if (!goesOn()) return;
        setDoing("Sending your answer…");
      }
      const { redirect } = await apiOrNoAnswer<{ redirect: string }>("/api/oauth/answer", { query, approve, ...(assertion !== undefined ? { assertion } : {}) }, hasRedirect);
      if (goesOn()) leave(approve, request, redirect);
    } catch (e) {
      if (mounted.current) failed(approve, e);
    } finally {
      busy.current = false;
      setDoing(undefined);
    }
  };

  return (
    <Frame heading={heading} title={headingOf(stage)}>
      {notice !== undefined && <ErrorState title={notice.title} message={<CommandText text={notice.message} />} />}
      {(stage.kind === "checking" || stage.kind === "reading") && <LoadingState />}
      {stage.kind === "stopped" && (
        <ErrorState
          title="Klyro does not accept this request"
          message={
            <>
              <CommandText text={stage.message} />. {START_AGAIN}
            </>
          }
        />
      )}
      {stage.kind === "failed" && <ErrorState title="The request could not be read" message={<CommandText text={stage.message} />} onRetry={retry} />}
      {stage.kind === "asking" && (
        <Asked request={stage.request}>
          <Answer key={`${stage.turn}-${prompts}`} request={stage.request} busy={doing !== undefined} onAnswer={(approve) => void answer(approve, stage.request)} />
          <p className="status" role="status">
            {doing}
          </p>
        </Asked>
      )}
      {stage.kind === "answered" && <Answered {...stage} />}
    </Frame>
  );
}

/** Whether the buttons are off, and a press that counts only while they are not. */
function useHold(): { held: boolean; press: (act: () => void) => void } {
  const [held, setHeld] = useState(true);
  // Beside the state, for a press that comes before the page is drawn again.
  const now = useRef(true);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const set = (on: boolean) => {
      now.current = on;
      setHeld(on);
    };
    const hold = () => {
      clearTimeout(timer);
      set(true);
      // A timer, not a comparison of times: the clock may stand still or jump.
      timer = setTimeout(() => set(false), HOLD_MS);
    };
    const shown = () => {
      if (document.visibilityState === "visible") hold();
    };
    hold();
    document.addEventListener("visibilitychange", shown);
    addEventListener("focus", hold);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
      removeEventListener("focus", hold);
    };
  }, []);
  return {
    held,
    press: (act) => {
      if (!now.current) act();
    },
  };
}

/** Approve and Deny. They appear anew, and so are off at first, for each read of the request and after a prompt that gave nothing. */
function Answer({ request, busy, onAnswer }: { request: OAuthRequestView; busy: boolean; onAnswer: (approve: boolean) => void }) {
  const { held, press } = useHold();
  return (
    <div className="authorize-buttons">
      <Button disabled={held} busy={busy} onClick={() => press(() => onAnswer(true))}>
        {request.needsSignature ? "Approve with your passkey" : "Approve"}
      </Button>
      <Button variant="secondary" disabled={held || busy} onClick={() => press(() => onAnswer(false))}>
        Deny
      </Button>
      <p>Both lead to {request.kind === "app" ? "the app on this device that opens the Klyro app's address" : request.redirectHost}</p>
    </div>
  );
}

function ScopeList({ label, kind, scopes }: { label: string; kind: OAuthClientKind; scopes: readonly OAuthScopeName[] }) {
  const words = kind === "app" ? APP_SCOPES : SCOPES;
  return (
    <>
      <p className="authorize-label">{label}</p>
      <ul className="authorize-scopes">
        {scopes.map((s) => (
          <li key={s}>{words[s]}</li>
        ))}
      </ul>
    </>
  );
}

/** What the client is to Klyro, in words. */
function standing({ client, scopes }: OAuthRequestView): string {
  if (client.scopes.length === 0) return "This client is new: you have not approved it before.";
  return scopes.every((s) => client.scopes.includes(s)) ? "You approved this client before, and it asks for nothing more." : "You approved this client before, and now it asks for more.";
}

/** The request, with `children` (the buttons) after its whole address. All of the client's text is plain text here. */
function Asked({ request, children }: { request: OAuthRequestView; children: ReactNode }) {
  const { kind, client, redirectUri, redirectHost, loopback, scopes } = request;
  const app = kind === "app";
  const name = shownName(client.name);
  const others = client.redirectUris.filter((uri) => uri !== redirectUri);
  const registered = new Date(client.registeredAt).toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" });
  return (
    <>
      {app && <p>Klyro cannot check that it is the app: any program can ask with this address.</p>}
      <Card className="authorize-name">
        {name === undefined ? (
          <p>The client gave no name.</p>
        ) : (
          <>
            <p className="muted">The client calls itself this. Klyro did not check it:</p>
            <p className="authorize-named">
              <bdi>{name}</bdi>
            </p>
          </>
        )}
      </Card>

      <p className="authorize-label">Your answer goes to:</p>
      <p className="authorize-host">{app ? "The app on this device that opens the Klyro app's address" : redirectHost}</p>
      {app ? (
        <p>This device decides which app that is. Klyro cannot see it.</p>
      ) : (
        <p>{loopback ? "That is a program on the device this browser runs on." : "That is another host on the network, not a program on this device."}</p>
      )}

      <p>{standing(request)}</p>
      {client.scopes.length > 0 && <ScopeList label="It may already:" kind={kind} scopes={client.scopes} />}
      <ScopeList label="It asks now to:" kind={kind} scopes={scopes} />
      <p>{app ? "None of this lets it answer a decision or change anything." : "None of this lets it answer a decision or change a setting."}</p>

      <p>
        <strong>Approve only what you started yourself a moment ago.</strong> For anything else, close this page: that sends nothing.
      </p>

      <p className="authorize-label">The whole address your answer goes to:</p>
      <p className="authorize-address">
        <code>{redirectUri}</code>
      </p>

      {children}

      <p>
        The client registered {ago(client.registeredAt)}, on {registered}.
      </p>
      {others.length === 0 ? (
        <p>It registered no other address.</p>
      ) : (
        <>
          <p className="authorize-label">It also registered these addresses. The port of one on this device may differ from this request's:</p>
          <ul className="authorize-scopes">
            {others.map((uri, i) => (
              <li key={i}>
                <code>{uri}</code>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** After the answer: where the page goes, or why it stays. */
function Answered({ client, approved, host, goes, back }: Extract<Stage, { kind: "answered" }>) {
  if (client === "app" && approved && back !== undefined) return <Approved address={back} />;
  if (goes === "now") return <LoadingState label={`Going to ${host}…`} />;
  if (goes === "nowhere") {
    return (
      <ErrorState
        title="This page does not go back to the client"
        message={`Klyro's answer leads to another address than the one that was shown, so the page does not open it.${approved ? ` The client got nothing. ${client === "app" ? START_AGAIN_IN_APP : START_AGAIN}` : ""}`}
      />
    );
  }
  return (
    <>
      <p role="status">The client got no access. It does not know yet: it hears of it when you go back. You can also close this page.</p>
      {back !== undefined && (client === "app" ? <OpenApp label="Go back to the app" address={back} /> : <GoBack host={host} address={back} />)}
    </>
  );
}

/** Opens the app's address. The page stays, whether or not the browser follows a private scheme. */
function openApp(address: string): void {
  try {
    location.replace(address);
  } catch {
    // Some browsers throw for a scheme nothing on the device opens; the button stays for another try.
  }
}

/** Opens the app's address on each press: the page stays open, and the browser may not have followed it before. */
function OpenApp({ label, address }: { label: string; address: string }) {
  const { held, press } = useHold();
  return (
    <div className="authorize-buttons">
      <Button variant="secondary" disabled={held} onClick={() => press(() => openApp(address))}>
        {label}
      </Button>
    </div>
  );
}

/** After Approve for the app: the page opened the address already, and offers it again while its code counts. */
function Approved({ address }: { address: string }) {
  const ended = useCodeEnd();
  if (ended) return <p role="status">The approval's code has ended. If the app did not connect, start again in the app.</p>;
  return (
    <>
      <p role="status">Your answer goes to the app that opens the Klyro app's address. If no app opened, press the button within a minute.</p>
      <OpenApp label="Open the app" address={address} />
    </>
  );
}

/** Whether a code that came as the component appeared has ended. */
function useCodeEnd(): boolean {
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    const start = Date.now();
    const timer = setTimeout(() => setEnded(true), CODE_MS);
    // A phone stops the timers of a page behind the app it opened, so the time is compared too when the page comes back.
    const shown = () => {
      if (Date.now() - start >= CODE_MS) setEnded(true);
    };
    document.addEventListener("visibilitychange", shown);
    addEventListener("focus", shown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
      removeEventListener("focus", shown);
    };
  }, []);
  return ended;
}

/** Opens the client's address, once. */
function GoBack({ host, address }: { host: string; address: string }) {
  const { held, press } = useHold();
  const [gone, setGone] = useState(false);
  const went = useRef(false);
  const go = () => {
    if (went.current) return;
    went.current = true;
    setGone(true);
    location.replace(address);
  };
  return (
    <div className="authorize-buttons">
      <Button variant="secondary" disabled={held} busy={gone} onClick={() => press(go)}>
        Go back to {host}
      </Button>
    </div>
  );
}
