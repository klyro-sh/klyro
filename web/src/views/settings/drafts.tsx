import { createContext, type ReactNode, type RefObject, useContext, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { Button, SaveBar, useToast } from "../../components";
import { useNarrow } from "../../narrow";
import { UnsavedContext } from "../../unsaved";
import { type Act, type Change, EMPTY, type Handle, lineOf, reduce, type SettingResult, shownOf, type State } from "./bar-state";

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
  return row.querySelector<HTMLElement>(["input", ".k-select", "textarea"].map((field) => `${field}:not([disabled])`).join()) ?? row.querySelector<HTMLElement>("button:not([disabled])");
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
  const count = state.changes.length;
  // Before the paint, so that no press on a link comes before the page knows of the change it would lose.
  const unsaved = useContext(UnsavedContext);
  useLayoutEffect(() => unsaved?.hold("Settings", count), [unsaved, count]);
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
  readonly edit: Edit;
}

/**
 * Joins a row's draft to the bar while it differs from the saved value. `base` is the value the server has: the saved one,
 * or one it accepted that the page has not read back yet. `wrote` is the result that the bar's own save gave.
 */
export function useJoined(row: RefObject<HTMLElement | null>, { label, saved, draft, error, edit }: JoinedRow) {
  const id = useId();
  const rows = useContext(RowsContext);
  const saving = useContext(SavingContext) === id;
  const [at, setAt] = useState({ saved, base: saved });
  const [wrote, setWrote] = useState<SettingResult>();
  // During the render, as useDraft does: a new saved value counts from the first render that has it.
  if (at.saved !== saved) setAt({ saved, base: saved });
  const base = at.saved === saved ? at.base : saved;
  const pending = draft !== base;

  const save = async () => {
    const done = await edit.onSave();
    // A declined question leaves the row with the result it had.
    if (done !== undefined) setWrote(done);
    // A value the page has read meanwhile is newer than this one.
    if (done?.error === false) setAt((now) => (now.saved === saved ? { saved, base: draft } : now));
    return done;
  };
  const handle = useRef<Handle>({ save, undo: () => {}, row });
  const before = useRef({ draft, base });
  const command = error === undefined ? edit.command : undefined;
  const from = edit.say?.(base);
  const to = edit.say?.(draft);
  // Before the paint, so that the bar never shows another change than the one its Save sends.
  useLayoutEffect(() => {
    handle.current.save = save;
    handle.current.undo = () => edit.onUndo(base);
  });
  useLayoutEffect(() => {
    const edited = before.current.draft !== draft && before.current.base === base;
    before.current = { draft, base };
    if (pending) rows?.put({ id, label, from, to, command, error, handle: handle.current }, edited);
    else rows?.drop(id, edited);
  }, [rows, id, pending, draft, base, label, from, to, command, error]);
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
            busy={saving !== undefined}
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
