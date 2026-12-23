import { useCallback, useEffect, useRef, useState } from "react";

/** The field of history.state that marks an entry this hook pushed. */
const MARK = "klyroChosen";

/** The entry's state as an object; anything else a page may have stored has no fields to keep. */
function stateFields(): Record<string, unknown> {
  const state: unknown = history.state;
  return typeof state === "object" && state !== null ? (state as Record<string, unknown>) : {};
}

const isMarked = () => stateFields()[MARK] === true;

/** The page's address with `param` set to `id`, or without it; the path, the other parameters and the fragment stay. */
function addressWith(param: string, id: string | undefined): string {
  const url = new URL(location.href);
  if (id === undefined) url.searchParams.delete(param);
  else url.searchParams.set(param, id);
  return url.href;
}

function readId(param: string): string | undefined {
  const id = new URL(location.href).searchParams.get(param);
  return id === null || id === "" ? undefined : id;
}

export interface Chosen {
  /** The chosen item's id, or undefined when the address names none. */
  id: string | undefined;
  choose(id: string): void;
  close(): void;
}

/**
 * Keeps a page's chosen item in the address, as the query parameter `param`, so that the
 * browser's Back returns to the list however many items were opened. A page uses it once.
 *
 * The id is untrusted: any link can set it. A page finds its item by comparing ids with the ones
 * it has, shows nothing open for an id that matches none, and encodes the id before it goes into a request.
 */
export function useChosen(param: string): Chosen {
  const [id, setId] = useState(() => readId(param));
  // Set from history.back() until its popstate, with the item chosen in between, if any.
  const leaving = useRef<{ next: string | undefined } | undefined>(undefined);

  const open = useCallback(
    (next: string) => {
      if (isMarked()) {
        history.replaceState(history.state, "", addressWith(param, next));
      } else {
        // A link opened an item here: take it out of this entry, so that Back returns to the list.
        if (new URL(location.href).searchParams.has(param)) history.replaceState(history.state, "", addressWith(param, undefined));
        history.pushState({ ...stateFields(), [MARK]: true }, "", addressWith(param, next));
      }
      setId(readId(param));
    },
    [param],
  );

  useEffect(() => {
    const onPop = () => {
      const next = leaving.current?.next;
      leaving.current = undefined;
      if (next === undefined) setId(readId(param));
      else open(next);
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [param, open]);

  const choose = useCallback(
    (next: string) => {
      if (leaving.current !== undefined) leaving.current.next = next;
      else open(next);
    },
    [open],
  );

  const close = useCallback(() => {
    if (leaving.current !== undefined) return;
    if (isMarked()) {
      leaving.current = { next: undefined };
      history.back();
      return;
    }
    history.replaceState(history.state, "", addressWith(param, undefined));
    setId(undefined);
  }, [param]);

  return { id, choose, close };
}
