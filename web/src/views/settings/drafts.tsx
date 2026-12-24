import { createContext, type ReactNode, type RefObject, useContext, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { Button, SaveBar, useToast } from "../../components";
import { useNarrow } from "../../narrow";

/** What a change did, as its row shows it. */
export interface SettingResult {
  readonly text: string;
  readonly error: boolean;
}

const NO_RESULT: SettingResult = { text: "", error: false };

/** A row's own result line and its `save`, which clears the line as it starts: an old result must not stand beside a change that is still being signed. */
export function useResult(save: (value: string) => Promise<SettingResult>): [SettingResult, (value: string) => Promise<SettingResult>] {
  const [result, setResult] = useState(NO_RESULT);
  const send = async (value: string) => {
    setResult(NO_RESULT);
    const done = await save(value);
    setResult(done);
    return done;
  };
  return [result, send];
}

/** Where the focus goes in a row: its first enabled field, else its first enabled button. */
export function firstControl(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>(["input", "select", "textarea"].map((tag) => `${tag}:not([disabled])`).join()) ?? row.querySelector<HTMLElement>("button:not([disabled])");
}

/** What the bar does with a change, by the row's newest render. */
interface Handle {
  /** Asks the row's question, signs and sends; undefined when the owner declined the question. */
  save: () => Promise<SettingResult | undefined>;
  undo: () => void;
  readonly row: RefObject<HTMLElement | null>;
}

/** What a row says of its unsaved change. */
export interface ChangeText {
  readonly label: string;
  /** The saved and the new value as the control shows them; none for one of several parts, such as a list. */
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  /** The command it runs; none with an error. */
  readonly command?: string | undefined;
  readonly error?: string | undefined;
  /** The row sends something of its own, such as Reset of a saved mapping. */
  readonly busy: boolean;
}

export interface Change extends ChangeText {
  readonly id: string;
  readonly handle: Handle;
}

/** The bar's line for a change. */
function lineOf({ label, from, to, error }: ChangeText): string {
  if (error !== undefined) return `${label}: not valid`;
  return from === undefined || to === undefined ? `${label}: changed` : `${label}: ${from} to ${to}`;
}

/** Where the focus goes after a press; `n` makes each request a new one. */
interface FocusRequest {
  readonly n: number;
  readonly to: "bar" | "save" | "row";
  readonly row: HTMLElement | null;
  /** After a save the focus moves only when nothing else has it by then. */
  readonly afterSave: boolean;
}

/**
 * What the bar holds. It is one state, since a save's end changes most of it in one step. These rules hold after every act:
 * - `shown` names one of `changes`, and is undefined only when there is none.
 * - While `saving` is set it is the one `shown`, still in `changes`, and `said` is undefined.
 * - `left` is true only while `saving` is set.
 * - A refusal in `said` is about the one `shown`: when another comes to show, it goes. An accepted result stays above the next.
 * - `said` and `toast` are never both set: a result shows in one place.
 * - When `shown` changes by neither an edit nor a choice, `swapped` gets a new number, and the bar ignores presses for a moment.
 */
export interface State {
  /** In the order in which they were first changed. */
  readonly changes: readonly Change[];
  /** The one the bar shows. */
  readonly shown?: string | undefined;
  /** The one that is being saved: the bar keeps it, whatever else changes. */
  readonly saving?: string | undefined;
  /** Its row gave it up while it was being saved. */
  readonly left: boolean;
  /** What the last save did, above or below the change, until the next edit, press or choice. */
  readonly said?: SettingResult | undefined;
  /** The text of the hidden status line. */
  readonly spoken: string;
  /** Says it in a toast, since neither the bar nor the row shows it. */
  readonly toast?: SettingResult | undefined;
  /** Another number each time the bar came to show a change the owner neither edited nor chose; undefined once they did. */
  readonly swapped?: number | undefined;
  readonly focus?: FocusRequest | undefined;
  readonly n: number;
}

export type Act =
  | { readonly kind: "put"; readonly change: Change; readonly edited: boolean }
  | { readonly kind: "drop"; readonly id: string; readonly edited: boolean }
  | { readonly kind: "choose"; readonly id: string }
  | { readonly kind: "undo"; readonly row: HTMLElement | null }
  | { readonly kind: "start"; readonly id: string }
  | {
      readonly kind: "end";
      readonly id: string;
      readonly done: SettingResult | undefined;
      readonly row: HTMLElement | null;
      /** Whether the owner can see the row, which then shows the result itself. */
      readonly rowShows: boolean;
      readonly fromSave: boolean;
    };

export const EMPTY: State = { changes: [], left: false, spoken: "", n: 0 };

const shownOf = ({ changes, shown }: State): Change | undefined => changes.find(({ id }) => id === shown);

/** `next`, with the hidden line saying the bar's own once the number of changes or the one it shows is another. */
function spoken(was: State, next: State): State {
  if (was.changes.length === next.changes.length && was.shown === next.shown) return next;
  const shown = shownOf(next);
  return { ...next, spoken: shown === undefined ? "" : lineOf(shown) };
}

/** `state` without a change; the first of the others shows in its place. */
function without(state: State, id: string): State {
  const changes = state.changes.filter((change) => change.id !== id);
  if (state.shown !== id) return { ...state, changes };
  return { ...state, changes, shown: changes[0]?.id, swapped: state.n + 1, n: state.n + 1 };
}

const accepted = (done: SettingResult | undefined): boolean => done !== undefined && !done.error;

/** Where the focus goes after a save: back to Save while its change stays, else to the next change, else to the row. */
const focusAfter = (gone: boolean, next: Change | undefined): FocusRequest["to"] => (!gone ? "save" : next === undefined ? "row" : "bar");

/** Where a result is said: in the bar, by the hidden line alone, or in a toast. `gone`: its change left the bar; `next`: the one that shows now. */
function outcome(done: SettingResult, gone: boolean, next: Change | undefined, rowShows: boolean): Pick<State, "said" | "toast" | "spoken"> {
  const line = next === undefined ? "" : lineOf(next);
  if (!gone) return { said: done, toast: undefined, spoken: done.text };
  if (!done.error && next !== undefined) return { said: done, toast: undefined, spoken: `${done.text}. Next: ${line}` };
  // The bar shows a refusal with its change, never with another one; the toast is a live region of its own.
  if (done.error || !rowShows) return { said: undefined, toast: done, spoken: line };
  return { said: undefined, toast: undefined, spoken: done.text };
}

/** What the bar holds after `act`. It reads only what it is given, never the page. */
export function reduce(state: State, act: Act): State {
  switch (act.kind) {
    case "put": {
      const { change } = act;
      const known = state.changes.some(({ id }) => id === change.id);
      const changes = known ? state.changes.map((other) => (other.id === change.id ? change : other)) : [...state.changes, change];
      const next = { ...state, changes, left: state.left && state.saving !== change.id };
      // While a save runs the bar keeps its change.
      if (!act.edited || state.saving !== undefined) return spoken(state, { ...next, shown: state.shown ?? change.id });
      return spoken(state, { ...next, shown: change.id, said: undefined, swapped: undefined });
    }
    case "drop": {
      if (!state.changes.some(({ id }) => id === act.id)) return state;
      if (state.saving === act.id) return { ...state, left: true };
      const next = without(state, act.id);
      // A refusal belongs to the change it was about.
      const stays = !act.edited && (state.said?.error !== true || state.shown !== act.id);
      return spoken(state, { ...next, said: stays ? state.said : undefined });
    }
    case "choose":
      return spoken(state, { ...state, shown: act.id, said: undefined, swapped: undefined });
    case "undo":
      return { ...state, said: undefined, focus: { n: state.n + 1, to: "row", row: act.row, afterSave: false }, n: state.n + 1 };
    case "start":
      return { ...state, saving: act.id, left: false, said: undefined, spoken: "", toast: undefined };
    case "end": {
      const { id, done, row, rowShows, fromSave } = act;
      const gone = accepted(done) || state.left;
      const after = gone ? without(state, id) : state;
      const shown = shownOf(after);
      const n = after.n + 1;
      return {
        ...after,
        saving: undefined,
        left: false,
        n,
        focus: fromSave ? { n, to: focusAfter(gone, shown), row, afterSave: true } : state.focus,
        ...(done === undefined ? {} : outcome(done, gone, shown, rowShows)),
      };
    }
  }
}

/** Whether a row is on the page and in no hidden section and no closed track or role. */
function shows(row: HTMLElement | null): row is HTMLElement {
  return row !== null && row.isConnected && row.closest("[hidden], details:not([open])") === null;
}

interface Rows {
  /** Tells the bar of a change; `edited` says that the owner made it just now. */
  put(change: Change, edited: boolean): void;
  drop(id: string, edited: boolean): void;
  /** Undoes a change as its row or the bar asks, and gives the focus to the row's control. */
  undo(handle: Handle): void;
}

const RowsContext = createContext<Rows | undefined>(undefined);
/** Which row's change is being saved. Apart from the bar's state, so that a key typed in one row renders no other. */
const SavingContext = createContext<string | undefined>(undefined);
const BarContext = createContext<{ readonly state: State; readonly act: (act: Act) => void; readonly undo: Rows["undo"] } | undefined>(undefined);

/** Holds the unsaved changes of the page's rows, for the one bar that saves them. */
export function Drafts({ children }: { children: ReactNode }) {
  const [state, act] = useReducer(reduce, EMPTY);
  const rows = useMemo<Rows>(
    () => ({
      put: (change, edited) => act({ kind: "put", change, edited }),
      drop: (id, edited) => act({ kind: "drop", id, edited }),
      undo: (handle) => {
        act({ kind: "undo", row: handle.row.current });
        handle.undo();
      },
    }),
    [],
  );
  const bar = useMemo(() => ({ state, act, undo: rows.undo }), [state, rows]);
  return (
    <RowsContext value={rows}>
      <SavingContext value={state.saving}>
        <BarContext value={bar}>{children}</BarContext>
      </SavingContext>
    </RowsContext>
  );
}

/** What a row that joins the bar gives it. */
export interface Edit {
  /** The command that saves the draft. */
  readonly command: string;
  /** A value as the control shows it; none for a control of several parts. */
  readonly say?: ((value: string) => string) | undefined;
  /** Asks the row's question, if it has one, then signs and sends the draft; undefined when the owner declined. */
  readonly onSave: () => Promise<SettingResult | undefined>;
  /** Puts a value back in the control. */
  readonly onUndo: (value: string) => void;
}

interface JoinedRow {
  readonly label: string;
  readonly saved: string;
  readonly draft: string;
  readonly error: string | undefined;
  readonly busy: boolean;
  readonly edit: Edit | undefined;
}

/**
 * Joins a row's draft to the bar while it differs from the saved value. `base` is the value the server has: the saved one,
 * or one it accepted that the page has not read back yet. `wrote` is the result that the bar's own save gave.
 */
export function useJoined(row: RefObject<HTMLElement | null>, { label, saved, draft, error, busy, edit }: JoinedRow) {
  const id = useId();
  const rows = useContext(RowsContext);
  const saving = useContext(SavingContext) === id;
  const [at, setAt] = useState({ saved, base: saved });
  const [wrote, setWrote] = useState<SettingResult>();
  // During the render, as useDraft does: a new saved value counts from the first render that has it.
  if (at.saved !== saved) setAt({ saved, base: saved });
  const base = at.saved === saved ? at.base : saved;
  const pending = edit !== undefined && draft !== base;

  const save = async () => {
    const done = await edit?.onSave();
    // A declined question leaves the row with the result it had.
    if (done !== undefined) setWrote(done);
    // A value the page has read meanwhile is newer than this one.
    if (done?.error === false) setAt((now) => (now.saved === saved ? { saved, base: draft } : now));
    return done;
  };
  const handle = useRef<Handle>({ save, undo: () => {}, row });
  const before = useRef({ draft, base });
  const command = error === undefined ? edit?.command : undefined;
  const from = edit?.say?.(base);
  const to = edit?.say?.(draft);
  // Before the paint, so that the bar never shows another change than the one its Save sends.
  useLayoutEffect(() => {
    handle.current.save = save;
    handle.current.undo = () => edit?.onUndo(base);
  });
  useLayoutEffect(() => {
    const edited = before.current.draft !== draft && before.current.base === base;
    before.current = { draft, base };
    if (pending) rows?.put({ id, label, from, to, command, error, busy, handle: handle.current }, edited);
    else rows?.drop(id, edited);
  }, [rows, id, pending, draft, base, label, from, to, command, error, busy]);
  useLayoutEffect(() => () => rows?.drop(id, false), [rows, id]);

  return { base, pending, saving, wrote, undo: () => rows?.undo(handle.current) };
}

/** How long Save and Undo wait after the bar came to show another change by itself, in ms: a double click must not reach it. */
const SWAP_MS = 500;

const SAVE_BUTTON = ".k-save-actions button:last-child";

/**
 * The one Save of the page: it shows one unsaved change with its command, lists the others, and saves exactly the one it
 * shows, by its row's own code. It asks and signs nothing itself. `heading` takes the focus where nothing else can.
 */
export function DraftBar({ heading }: { heading: RefObject<HTMLElement | null> }) {
  const context = useContext(BarContext);
  if (context === undefined) throw new Error("DraftBar needs Drafts around it.");
  const { state, act, undo } = context;
  const { changes, saving, said, swapped, focus, toast } = state;
  const shown = shownOf(state);
  const bar = useRef<HTMLDivElement>(null);
  const toaster = useToast();
  /** Set at once, where the state waits for a render: of two presses in one go, the second must find it. */
  const running = useRef(false);
  const quietUntil = useRef(0);
  useLayoutEffect(() => {
    quietUntil.current = swapped === undefined ? 0 : performance.now() + SWAP_MS;
  }, [swapped]);
  const ignored = () => running.current || performance.now() < quietUntil.current;

  useBarPlace(bar, shown !== undefined);
  useLayoutEffect(() => {
    if (focus === undefined) return;
    const button = bar.current?.querySelector<HTMLElement>(SAVE_BUTTON) ?? null;
    const at = document.activeElement;
    // A browser may leave the focus on a button that was turned off.
    if (focus.afterSave && at !== null && at !== document.body && at !== button) return;
    if (focus.to === "save") return button?.focus();
    if (focus.to === "bar") {
      const line = bar.current?.querySelector<HTMLElement>(".k-save-text > p");
      if (line == null) return;
      line.tabIndex = -1;
      return line.focus();
    }
    (shows(focus.row) ? (firstControl(focus.row) ?? heading.current) : heading.current)?.focus();
  }, [focus, heading]);
  useEffect(() => {
    if (toast !== undefined) toaster.show(toast.text, toast.error ? "bad" : "good");
  }, [toast, toaster]);

  const save = async ({ id, handle }: Change) => {
    if (ignored()) return;
    running.current = true;
    const fromSave = document.activeElement !== null && document.activeElement === bar.current?.querySelector(SAVE_BUTTON);
    act({ kind: "start", id });
    let done: SettingResult | undefined;
    try {
      done = await handle.save();
    } catch (e) {
      done = { text: `Not changed: ${(e as Error).message}`, error: true };
    }
    running.current = false;
    const row = handle.row.current;
    act({ kind: "end", id, done, row, rowShows: shows(row), fromSave });
  };

  return (
    <>
      <p className="k-sr-only" role="status" data-bar-status="">
        {state.spoken}
      </p>
      {shown !== undefined && (
        <div ref={bar} className="setting-bar" role="group" aria-label="Unsaved changes">
          {said?.error === false && <p className="setting-bar-ran">{said.text}</p>}
          <SaveBar
            change={lineOf(shown)}
            command={shown.command}
            error={shown.error ?? (said?.error === true ? said.text : undefined)}
            canSave={shown.error === undefined}
            busy={saving !== undefined || shown.busy}
            onUndo={() => {
              if (!ignored()) undo(shown.handle);
            }}
            onSave={() => void save(shown)}
          >
            {changes.length > 1 && (
              <details className="setting-bar-list">
                <summary>All {changes.length} changes</summary>
                <ul>
                  {changes.map((change) => (
                    <li key={change.id}>
                      <Button variant="text" aria-current={change.id === shown.id ? "true" : undefined} disabled={saving !== undefined} onClick={() => act({ kind: "choose", id: change.id })}>
                        {lineOf(change)}
                      </Button>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </SaveBar>
        </div>
      )}
    </>
  );
}

/**
 * Keeps the bar above the navigation where that is at the window's bottom, and the page's scroll clear of both, so that no
 * control that takes the focus lies under them. Measured, since the "Reconnecting…" line and a long command change them.
 */
function useBarPlace(bar: RefObject<HTMLElement | null>, on: boolean): void {
  const narrow = useNarrow();
  useLayoutEffect(() => {
    const element = bar.current;
    if (!on || element === null) return;
    const root = document.documentElement;
    const navigation = narrow ? document.querySelector<HTMLElement>("header.side") : null;
    const place = () => {
      const below = navigation?.getBoundingClientRect().height ?? 0;
      element.style.bottom = `${below}px`;
      root.style.scrollPaddingBottom = `${below + element.getBoundingClientRect().height}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    if (navigation !== null) observer.observe(navigation);
    return () => {
      observer.disconnect();
      root.style.removeProperty("scroll-padding-bottom");
    };
  }, [bar, on, narrow]);
}
