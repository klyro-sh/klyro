import { describe, expect, it } from "vitest";
import { type Act, type Change, EMPTY, reduce, type State } from "./bar-state";

describe("reduce", () => {
  const change = (id: string, to = "2"): Change => ({ id, label: id, from: "1", to, command: `set ${id} ${to}`, busy: false, handle: { save: async () => undefined, undo: () => {}, row: { current: null } } });
  const put = (id: string, to?: string): Act => ({ kind: "put", change: change(id, to), edited: true });
  const drop = (id: string): Act => ({ kind: "drop", id, edited: false });
  const start = (id: string): Act => ({ kind: "start", id });
  const end = (id: string, done: { text: string; error: boolean } | undefined, rowShows = false): Act => ({ kind: "end", id, done, row: null, rowShows, fromSave: true });
  const RAN = { text: "Ran: x", error: false };
  const REFUSED = { text: "Not changed: x", error: true };
  const run = (...acts: Act[]): State => acts.reduce(reduce, EMPTY);
  /** What the owner sees and hears, and where the focus goes. */
  const seen = ({ changes, shown, saving, said, spoken, toast, swapped, focus }: State) => ({ ids: changes.map(({ id }) => id).join(), shown, saving, said: said?.text, spoken, toast: toast?.text, swapped: swapped !== undefined, to: focus?.to });
  type Seen = ReturnType<typeof seen>;
  const BASE: Seen = { ids: "a,b", shown: "b", saving: undefined, said: undefined, spoken: "b: 1 to 2", toast: undefined, swapped: false, to: undefined };
  /** What shows once `b` has gone. */
  const NEXT: Partial<Seen> = { ids: "a", shown: "a", spoken: "a: 1 to 2", swapped: true };

  it.each<[string, Act[], Partial<Seen>]>([
    ["shows the change edited last", [], {}],
    ["says no line again for another value of the same change", [put("b", "3")], {}],
    ["shows the chosen one", [{ kind: "choose", id: "a" }], { shown: "a", spoken: "a: 1 to 2" }],
    ["shows the first of the others when the shown one goes", [drop("b")], NEXT],
    ["ignores a change it does not have", [drop("c")], {}],
    ["keeps the saved one while another is edited", [start("b"), put("a", "3")], { saving: "b", spoken: "" }],
    ["shows the next after an accepted save", [start("b"), end("b", RAN)], { ...NEXT, said: "Ran: x", spoken: "Ran: x. Next: a: 1 to 2", to: "bar" }],
    ["keeps the change and its refusal", [start("b"), end("b", REFUSED)], { said: "Not changed: x", spoken: "Not changed: x", to: "save" }],
    ["says nothing after a declined question", [start("b"), end("b", undefined)], { spoken: "", to: "save" }],
    ["forgets a refusal with its change", [start("b"), end("b", REFUSED), drop("b")], { ...NEXT, to: "save" }],
    ["forgets a refusal at an edit", [start("b"), end("b", REFUSED), put("b", "3")], { spoken: "Not changed: x", to: "save" }],
    ["says a refusal in a toast when its row left meanwhile", [start("b"), drop("b"), end("b", REFUSED)], { ...NEXT, toast: "Not changed: x", to: "bar" }],
    ["gives the focus to the row on Undo", [{ kind: "undo", row: null }], { to: "row" }],
  ])("%s", (_, acts, want) => {
    expect(seen(run(put("a"), put("b"), ...acts))).toEqual({ ...BASE, ...want });
  });

  it("keeps the rules written at State through every five acts the page can send", () => {
    /** What the page can send in a state: the list, Save and Undo are off while a save runs, and only a running save ends. */
    const next = ({ changes, shown, saving }: State): Act[] => [
      ...["a", "b"].flatMap((id) => [put(id), { ...put(id), edited: false } as Act, drop(id), { ...drop(id), edited: true } as Act]),
      ...(saving !== undefined
        ? [end(saving, RAN), end(saving, RAN, true), end(saving, REFUSED), end(saving, undefined)]
        : [...changes.map(({ id }): Act => ({ kind: "choose", id })), ...(shown === undefined ? [] : [start(shown), { kind: "undo", row: null } as Act])]),
    ];
    const broken = new Set<string>();
    const check = (rule: string, holds: boolean) => void (holds || broken.add(rule));
    let steps = 0;
    const walk = (was: State, depth: number): void => {
      if (depth === 0) return;
      for (const act of next(was)) {
        const now = reduce(was, act);
        const ids = now.changes.map(({ id }) => id);
        steps++;
        check("shown is one of the changes", now.shown === undefined ? ids.length === 0 : ids.includes(now.shown));
        check("saving is the one shown, with nothing said", now.saving === undefined || (now.saving === now.shown && now.said === undefined));
        check("left only while saving", !now.left || now.saving !== undefined);
        check("said and toast are never both set", now.said === undefined || now.toast === undefined);
        if (now.shown !== was.shown) {
          check("a refusal goes with its change", now.said?.error !== true);
          const byOwner = act.kind === "choose" || (act.kind === "put" && act.edited);
          if (!byOwner && was.shown !== undefined) check("a swap gets a new number", now.swapped !== undefined && now.swapped !== was.swapped);
        }
        walk(now, depth - 1);
      }
    };
    walk(EMPTY, 5);
    expect([...broken]).toEqual([]);
    expect(steps).toBeGreaterThan(10_000);
  });

  it("leaves the last accepted change to its row, or says it in a toast when that does not show", () => {
    const last = (rowShows: boolean) => seen(run(put("a"), start("a"), end("a", RAN, rowShows)));
    expect(last(true)).toMatchObject({ ids: "", shown: undefined, spoken: "Ran: x", toast: undefined, to: "row" });
    expect(last(false)).toMatchObject({ ids: "", spoken: "", toast: "Ran: x", to: "row" });
  });
});
