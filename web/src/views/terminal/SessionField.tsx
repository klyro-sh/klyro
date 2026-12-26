import { type FormEvent, type MouseEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MAX_MESSAGE } from "../../../../src/web/shared";
import { ApiError } from "../../api";
import { Button, TextField, useToast } from "../../components";
import { runAction } from "../../run-action";

const TOO_LONG = `Too long: at most ${MAX_MESSAGE} characters.`;
const NO_ANSWER = "No answer from Klyro. The message may have been sent: look at the terminal before you send it again.";

/** A message being written to the open session, and how the last one went. */
export interface SessionDraft {
  readonly text: string;
  readonly tooLong: boolean;
  /** Whether a message is on its way: no other goes out before its answer. */
  readonly sending: boolean;
  /** The line under the field. */
  readonly line: { readonly text: string; readonly bad: boolean } | undefined;
  write(text: string): void;
  send(): Promise<void>;
}

/**
 * What SessionField shows, kept by the pane, so that it outlasts the field while the window is wide. It lives only in
 * memory: never in the address, the browser's storage or the console. It is dropped once the session is not `writable`.
 * A failure that comes while the field is not `shown` is said in a toast too.
 */
export function useSessionDraft(name: string, writable: boolean, shown: boolean): SessionDraft {
  const toast = useToast();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | undefined>();
  /** The message on its way, set at once, unlike `sending`: a double tap comes before the next render. */
  const underWay = useRef<symbol | undefined>(undefined);
  /** Whether the field shows now, for an answer that comes later; undefined once the pane is gone. */
  const showing = useRef<boolean | undefined>(undefined);
  const tooLong = text.length > MAX_MESSAGE;

  useLayoutEffect(() => {
    showing.current = shown;
    return () => {
      showing.current = undefined;
    };
  }, [shown]);
  useEffect(() => {
    if (writable) return;
    underWay.current = undefined;
    setSending(false);
    setText("");
    setNotice(undefined);
  }, [writable]);

  const send = async () => {
    if (underWay.current !== undefined || tooLong || text.trim() === "") return;
    const message = Symbol("message");
    underWay.current = message;
    setSending(true);
    setNotice(undefined);
    let failure: string | undefined;
    try {
      const result = await runAction({ kind: "session-send", session: name, text });
      // A success without Klyro's own answer, such as a proxy's page, says nothing about the message.
      if (typeof result?.command !== "string") throw new Error("the answer was not Klyro's");
    } catch (error) {
      failure = error instanceof ApiError && error.fromKlyro ? error.message : NO_ANSWER;
    }
    // The draft it came from may be dropped by now, and another begun.
    const kept = underWay.current === message;
    if (failure !== undefined && showing.current !== undefined && !(kept && showing.current)) toast.show(failure, "bad");
    if (!kept) return;
    underWay.current = undefined;
    setSending(false);
    if (failure === undefined) setText((now) => (now === text ? "" : now));
    setNotice(failure === undefined ? { text: "Sent", bad: false } : { text: failure, bad: true });
  };
  const write = (next: string) => {
    setText(next);
    setNotice(undefined);
  };
  return { text, tooLong, sending, line: tooLong ? { text: TOO_LONG, bad: true } : notice, write, send };
}

/** Writes one line to the open session, sent at once. It only shows `draft`, which the pane keeps. */
export function SessionField({ draft }: { draft: SessionDraft }) {
  const { text, tooLong, sending, line } = draft;
  const status = useRef<HTMLParagraphElement>(null);
  const { onFocus, onBlur } = useAboveKeyboard(status);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void draft.send();
  };
  /** Keeps the focus where it is, so a phone's keyboard stays open. A disabled Send lets the press through to the row. */
  const keepFocus = (event: MouseEvent) => {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
  };

  return (
    <form className="session-field" onSubmit={submit}>
      <div className="session-field-row" onMouseDown={keepFocus}>
        <TextField
          label="Write to this session"
          value={text}
          onChange={(event) => draft.write(event.target.value)}
          onFocus={onFocus}
          onBlur={onBlur}
          // The browser keeps no history of what was written.
          autoComplete="off"
          enterKeyHint="send"
        />
        <Button type="submit" disabled={sending || tooLong}>
          Send
        </Button>
      </div>
      <p ref={status} className={`session-field-status${line?.bad === true ? " bad" : ""}`} role="status">
        {line?.text}
      </p>
    </form>
  );
}

/**
 * While the field has the focus, scrolls the page so that `last`, its last line, stands above the on-screen
 * keyboard. The keyboard shrinks only the visual viewport, which scrollIntoView does not look at. A zoomed page
 * is left alone.
 */
function useAboveKeyboard(last: { readonly current: HTMLElement | null }) {
  const focused = useRef(false);
  const reveal = useCallback(() => {
    const view = window.visualViewport;
    if (!focused.current || !view || view.scale !== 1 || last.current === null) return;
    const hidden = last.current.getBoundingClientRect().bottom - (view.offsetTop + view.height);
    if (hidden > 0) window.scrollBy(0, hidden);
  }, [last]);
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    view.addEventListener("resize", reveal);
    return () => view.removeEventListener("resize", reveal);
  }, [reveal]);
  return {
    onFocus: () => {
      focused.current = true;
      reveal();
    },
    onBlur: () => {
      focused.current = false;
    },
  };
}
