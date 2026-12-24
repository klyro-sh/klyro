import { type FormEvent, type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { MAX_MESSAGE } from "../../../../src/web/shared";
import { ApiError } from "../../api";
import { Button, TextField } from "../../components";
import { runAction } from "../../run-action";

const TOO_LONG = `Too long: at most ${MAX_MESSAGE} characters.`;
const NO_ANSWER = "No answer from Klyro. The message may have been sent: look at the terminal before you send it again.";

/**
 * Writes one line to the open session, sent at once. The text lives only in this component's state: it is never
 * put in the address, the browser's storage or the console.
 */
export function SessionField({ name }: { name: string }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | undefined>();
  /** Set at once, unlike `sending`: a double tap comes before the next render. */
  const underWay = useRef(false);
  const status = useRef<HTMLParagraphElement>(null);
  const { onFocus, onBlur } = useAboveKeyboard(status);
  const tooLong = text.length > MAX_MESSAGE;

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (underWay.current || tooLong || text.trim() === "") return;
    underWay.current = true;
    setSending(true);
    setNotice(undefined);
    try {
      const result = await runAction({ kind: "session-send", session: name, text });
      // A success without Klyro's own answer, such as a proxy's page, says nothing about the message.
      if (typeof result?.command !== "string") throw new Error("the answer was not Klyro's");
      setText((now) => (now === text ? "" : now));
      setNotice({ text: "Sent", bad: false });
    } catch (error) {
      setNotice({ text: error instanceof ApiError && error.fromKlyro ? error.message : NO_ANSWER, bad: true });
    } finally {
      underWay.current = false;
      setSending(false);
    }
  };
  /** Keeps the focus where it is, so a phone's keyboard stays open. A disabled Send lets the press through to the row. */
  const keepFocus = (event: MouseEvent) => {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
  };

  const line = tooLong ? { text: TOO_LONG, bad: true } : notice;
  return (
    <form className="session-field" onSubmit={(event) => void send(event)}>
      <div className="session-field-row" onMouseDown={keepFocus}>
        <TextField
          label="Write to this session"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setNotice(undefined);
          }}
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
