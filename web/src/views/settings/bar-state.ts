// What the bar of Settings holds, and what each act does to it: no React, and nothing read from the page. drafts.tsx is the bar.
import type { RefObject } from "react";

/** What a change did, as its row shows it. */
export interface SettingResult {
  readonly text: string;
  readonly error: boolean;
}

/** What the bar does with a change, by the row's newest render. */
export interface Handle {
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
export function lineOf({ label, from, to, error }: ChangeText): string {
  if (error !== undefined) return `${label}: not valid`;
  return from === undefined || to === undefined ? `${label}: changed` : `${label}: ${from} to ${to}`;
}

/** Where the focus goes after a press; `n` makes each request a new one. */
export interface FocusRequest {
  readonly n: number;
  readonly to: "bar" | "save" | "row";
  readonly row: HTMLElement | null;
  /** After a save the focus moves only when nothing else has it by then. */
  readonly afterSave: boolean;
}

/** Which changes there are, and which one the bar shows. */
interface Showing {
  /** In the order in which they were first changed. */
  readonly changes: readonly Change[];
  /** The one the bar shows. */
  readonly shown?: string | undefined;
  /** The one that is being saved: the bar keeps it, whatever else changes. */
  readonly saving?: string | undefined;
  /** Its row gave it up while it was being saved. */
  readonly left: boolean;
  /** Another number each time the bar came to show a change the owner neither edited nor chose; undefined once they did. */
  readonly swapped?: number | undefined;
  /** The last number `swapped` had. */
  readonly swaps: number;
}

/** What the page says of the last save, and where it puts the focus. */
interface Telling {
  /** What the last save did, above or below the change, until the next edit, press or choice. */
  readonly said?: SettingResult | undefined;
  /** The text of the hidden status line. */
  readonly spoken: string;
  /** Says it in a toast, since neither the bar nor the row shows it. */
  readonly toast?: SettingResult | undefined;
  readonly focus?: FocusRequest | undefined;
}

/**
 * What the bar holds. It is one state, since a save's end changes most of it in one step. These rules hold after every act:
 * - `shown` names one of `changes`, and is undefined only when there is none.
 * - While `saving` is set it is the one `shown`, still in `changes`, and `said` is undefined.
 * - `left` is true only while `saving` is set.
 * - A refusal in `said` is about the one `shown`: when another comes to show, it goes. An accepted result stays above the next.
 * - `said` and `toast` are never both set: a result shows in one place.
 * - When another change comes to show in place of one, by neither an edit nor a choice, `swapped` gets a new number, and the bar
 *   ignores presses for a moment. The first change of an empty bar takes no one's place.
 */
export interface State extends Showing, Telling {}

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

export const EMPTY: State = { changes: [], left: false, swaps: 0, spoken: "" };

export const shownOf = ({ changes, shown }: Showing): Change | undefined => changes.find(({ id }) => id === shown);

/** Without a change; the first of the others shows in its place. */
function without(was: Showing, id: string): Showing {
  const changes = was.changes.filter((change) => change.id !== id);
  if (was.shown !== id) return { ...was, changes };
  return { ...was, changes, shown: changes[0]?.id, swapped: was.swaps + 1, swaps: was.swaps + 1 };
}

/** The changes and the one that shows, after `act`. */
function showing(was: Showing, act: Act): Showing {
  switch (act.kind) {
    case "put": {
      const { change } = act;
      const known = was.changes.some(({ id }) => id === change.id);
      const changes = known ? was.changes.map((other) => (other.id === change.id ? change : other)) : [...was.changes, change];
      const next = { ...was, changes, left: was.left && was.saving !== change.id };
      // While a save runs the bar keeps its change.
      if (!act.edited || was.saving !== undefined) return { ...next, shown: was.shown ?? change.id };
      return { ...next, shown: change.id, swapped: undefined };
    }
    case "drop":
      if (!was.changes.some(({ id }) => id === act.id)) return was;
      return was.saving === act.id ? { ...was, left: true } : without(was, act.id);
    case "choose":
      return { ...was, shown: act.id, swapped: undefined };
    case "undo":
      return was;
    case "start":
      return { ...was, saving: act.id, left: false };
    case "end": {
      const accepted = act.done !== undefined && !act.done.error;
      return { ...(accepted || was.left ? without(was, act.id) : was), saving: undefined, left: false };
    }
  }
}

/** Where a result is said: in the bar, by the hidden line alone, or in a toast. `gone`: its change left the bar; `next`: the one that shows now. */
function outcome(done: SettingResult, gone: boolean, next: Change | undefined, rowShows: boolean): Pick<Telling, "said" | "toast" | "spoken"> {
  const line = next === undefined ? "" : lineOf(next);
  if (!gone) return { said: done, toast: undefined, spoken: done.text };
  if (!done.error && next !== undefined) return { said: done, toast: undefined, spoken: `${done.text}. Next: ${line}` };
  // The bar shows a refusal with its change, never with another one; the toast is a live region of its own.
  if (done.error || !rowShows) return { said: undefined, toast: done, spoken: line };
  return { said: undefined, toast: undefined, spoken: done.text };
}

/** What is said and where the focus goes, after `act` made `now` of the changes in `was`. */
function telling(was: State, now: Showing, act: Act): Telling {
  const { said, spoken, toast, focus } = was;
  const same: Telling = { said, spoken, toast, focus };
  const next = shownOf(now);
  // The hidden line says the bar's own once the number of changes or the one it shows is another.
  const moved = was.changes.length !== now.changes.length || was.shown !== now.shown;
  const line = !moved ? spoken : next === undefined ? "" : lineOf(next);
  const n = (focus?.n ?? 0) + 1;
  switch (act.kind) {
    case "put":
      return { ...same, spoken: line, said: act.edited && was.saving === undefined ? undefined : said };
    case "drop": {
      if (now.changes === was.changes) return same;
      // A refusal belongs to the change it was about.
      const stays = !act.edited && (said?.error !== true || was.shown !== act.id);
      return { ...same, spoken: line, said: stays ? said : undefined };
    }
    case "choose":
      return { ...same, spoken: line, said: undefined };
    case "undo":
      return { ...same, said: undefined, focus: { n, to: "row", row: act.row, afterSave: false } };
    case "start":
      return { ...same, said: undefined, spoken: "", toast: undefined };
    case "end": {
      const gone = now.changes !== was.changes;
      // Back to Save while its change stays, else to the next change, else to the row.
      const to = !gone ? "save" : next === undefined ? "row" : "bar";
      return {
        ...same,
        ...(act.done === undefined ? {} : outcome(act.done, gone, next, act.rowShows)),
        focus: act.fromSave ? { n, to, row: act.row, afterSave: true } : focus,
      };
    }
  }
}

/** What the bar holds after `act`, both parts in one step. */
export function reduce(was: State, act: Act): State {
  const now = showing(was, act);
  // A row without a change drops nothing: the same state, so that nothing renders again.
  if (act.kind === "drop" && now === was) return was;
  return { ...now, ...telling(was, now, act) };
}
