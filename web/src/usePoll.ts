import { useCallback, useEffect, useRef, useState } from "react";
import { onChange, streaming, type Topic } from "./live";

/** Whether the owner is typing in a field that holds text. */
function typingText(): boolean {
  const active = document.activeElement;
  const field = active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && TEXT_INPUTS.has(active.type)) ? active : undefined;
  return field !== undefined && field.value !== "";
}
const TEXT_INPUTS: ReadonlySet<string> = new Set(["text", "search", "url", "email", "tel", "number", "password"]);

/** A reload now would take something from the owner: text they are typing, or the action dialog they have open. */
function held(): boolean {
  return typingText() || document.querySelector("dialog[open]") !== null;
}

function visible(): boolean {
  return document.visibilityState === "visible";
}

/** What each poll does as the tab shows, and as a hold ends. */
interface Waiting {
  readonly shown: () => void;
  readonly resume: () => void;
}
const waiting = new Set<Waiting>();

/** Tells the views that a hold ended (the action dialog closed), so a reload they put off runs now. */
export function released(): void {
  for (const poll of [...waiting]) poll.resume();
}

function tabShown(): void {
  for (const poll of [...waiting]) poll.shown();
}
// Focus has moved by the time a microtask runs, so the check sees where it went.
const holdMayEnd = () => queueMicrotask(released);

/**
 * Adds a poll to the page's one set of listeners; returns what takes it out. A browser runs microtasks between two
 * listeners of an event, so with a listener each the polls would not ask in the same turn, and `read` could not share.
 */
function wait(poll: Waiting): () => void {
  if (waiting.size === 0) {
    document.addEventListener("visibilitychange", tabShown);
    document.addEventListener("focusout", holdMayEnd);
    // Any dialog that closes ends its hold; `close` does not bubble, so it is caught on the way down.
    document.addEventListener("close", holdMayEnd, true);
  }
  waiting.add(poll);
  return () => {
    waiting.delete(poll);
    if (waiting.size > 0) return;
    document.removeEventListener("visibilitychange", tabShown);
    document.removeEventListener("focusout", holdMayEnd);
    document.removeEventListener("close", holdMayEnd, true);
  };
}

export interface Polled<T> {
  readonly data: T | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  reload(): Promise<void>;
}

export interface PollOptions {
  /** The stream's topics that reload the view; every event when left out, none when empty. */
  readonly on?: readonly Topic[];
  /** Polls every `everyMs` while the tab is visible even while the stream is open: for data no event reports. */
  readonly always?: boolean;
  /** Starts again when it changes, such as another session's name. */
  readonly key?: string;
  /** Reads nothing while true, such as a route this page's server does not serve. */
  readonly off?: boolean;
}

/**
 * Loads `load` now, again whenever the server's event stream reports one of
 * the view's topics or an action on the page reports a change, and every
 * `everyMs` while the tab is visible: always for data no event reports, else
 * only while the stream is down (polling is the fallback). Nothing is read
 * while the tab is hidden; it loads again as the tab shows. A reload the
 * stream or the timer asks for waits while the owner has text in the field
 * they are typing in or the action dialog open, and runs once the field
 * loses focus or the dialog closes; one after the owner's own action always
 * runs.
 */
export function usePoll<T>(load: () => Promise<T>, everyMs: number, options: PollOptions = {}): Polled<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const loader = useRef(load);
  loader.current = load;
  // Only the newest request may set state: an older poll that lands after a save must not undo it.
  const latest = useRef(0);
  const { always = false, key = "", off = false } = options;
  const topics = options.on?.join(" ");

  const reload = useCallback(async () => {
    const request = ++latest.current;
    setLoading(true);
    try {
      const value = await loader.current();
      if (request === latest.current) {
        setData(value);
        setError(undefined);
      }
    } catch (e) {
      if (request === latest.current) setError((e as Error).message);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (off) return;
    // An empty list wants no topic: dropping the "" that splitting "" gives leaves an empty set.
    const wanted = topics === undefined ? undefined : new Set(topics.split(" ").filter((t) => t !== ""));
    // A reload put off while the tab was hidden or the owner was busy.
    let pending = false;
    const soon = () => {
      if (!visible() || held()) pending = true;
      else {
        pending = false;
        void reload();
      }
    };
    const resume = () => {
      if (pending && visible() && !held()) soon();
    };
    void reload();
    const timer = setInterval(() => {
      if (always || !streaming()) soon();
    }, everyMs);
    const unsubscribe = onChange((local, about) => {
      if (local) void reload();
      else if (wanted === undefined || [...about].some((t) => wanted.has(t))) soon();
    });
    // A polled view catches up as the tab shows; one the stream keeps current only if it missed an event.
    const shown = () => {
      if (visible() && (always || pending || !streaming())) soon();
    };
    const stopWaiting = wait({ shown, resume });
    return () => {
      clearInterval(timer);
      unsubscribe();
      stopWaiting();
    };
  }, [reload, everyMs, always, key, topics, off]);

  return { data, error, loading, reload };
}
