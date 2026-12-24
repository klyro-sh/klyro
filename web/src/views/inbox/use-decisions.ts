// The first read of the decisions, which holds every open and answered one, with the answers this page just gave.
import { useEffect, useMemo, useRef, useState } from "react";
import type { DecisionsResponse, DecisionViewJson } from "../../../../src/web/shared";
import { read } from "../../api";
import { usePoll } from "../../usePoll";
import { idOf } from "./open-decision";

/** Answers the server accepted, by id, until a read newer than `base` shows them. */
interface Accepted {
  readonly base: DecisionsResponse | undefined;
  readonly answers: ReadonlyMap<string, { readonly chosen: string; readonly note: string; readonly at: string }>;
}

/** The view as the next read will show it, once the server accepted this answer. */
function answeredView(view: DecisionViewJson, given: { readonly chosen: string; readonly note: string; readonly at: string }): DecisionViewJson {
  return {
    ...view,
    decision: { ...view.decision, status: "answered", answer: { ...given, by: "page" } },
    signature: view.needsSignature ? { state: "signed" } : view.signature,
    settled: true,
  };
}

export function useDecisions() {
  const first = usePoll(() => read<DecisionsResponse>("/api/decisions"), 15_000, { on: ["decision"] });
  const raw = first.data;
  const newest = useRef(raw);
  useEffect(() => {
    newest.current = raw;
  });
  const [accepted, setAccepted] = useState<Accepted>();
  // The reload after an answer can fail or give way to a later one: until a read lands, the page shows the answer itself.
  const data = useMemo(() => {
    if (raw === undefined || accepted === undefined || accepted.base !== raw) return raw;
    return {
      ...raw,
      decisions: raw.decisions.map((v) => {
        const given = accepted.answers.get(idOf(v));
        return given === undefined ? v : answeredView(v, given);
      }),
    };
  }, [raw, accepted]);

  return {
    first,
    data,
    /** Shows an accepted answer, and reads the decisions again. A read asked for before this one can no longer land. */
    accept(answered: string, chosen: string, note: string) {
      const base = newest.current;
      setAccepted((prev) => ({
        base,
        answers: new Map(prev?.base === base ? prev?.answers : []).set(answered, { chosen, note, at: new Date().toISOString() }),
      }));
      void first.reload();
    },
  };
}
