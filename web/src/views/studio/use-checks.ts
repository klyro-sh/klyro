import { useEffect, useRef, useState } from "react";
import type { DraftChecksAnswer } from "../../../../src/web/shared";
import { api } from "../../api";
import { visibleText } from "../../visible-text";

/** What the checks say of the revision shown. */
export type Checks = { readonly kind: "running" } | { readonly kind: "failed"; readonly why: string } | { readonly kind: "answered"; readonly answer: DraftChecksAnswer };

/** Whether an answer is the checks', whole. By hand, since the server's zod schema is not for the browser. */
const isChecks = (data: Partial<DraftChecksAnswer>): data is DraftChecksAnswer => typeof data.hash === "string" && [data.errors, data.warnings, data.notRun].every(Array.isArray);

/**
 * Asks for the checks once for each revision, by its hash, and again on `again`: never on an event. An answer
 * about another revision counts as none, and `onOther` hears of it.
 */
export function useChecks(id: string, hash: string | undefined, onOther: () => void): { checks: Checks; again: () => void } {
  const [turn, setTurn] = useState(0);
  const [done, setDone] = useState<{ readonly hash: string; readonly turn: number; readonly checks: Checks }>();
  const other = useRef(onOther);
  other.current = onOther;
  useEffect(() => {
    if (hash === undefined) return;
    let live = true;
    const end = (checks: Checks) => setDone({ hash, turn, checks });
    api<Partial<DraftChecksAnswer>>(`/api/drafts/${id}/checks`).then(
      (answer) => {
        if (!live) return;
        if (!isChecks(answer)) return end({ kind: "failed", why: "the answer was not Klyro's" });
        if (answer.hash === hash) return end({ kind: "answered", answer });
        end({ kind: "failed", why: "they answered for another revision than the one shown" });
        other.current();
      },
      (e: unknown) => {
        if (live) end({ kind: "failed", why: visibleText((e as Error).message) });
      },
    );
    return () => {
      live = false;
    };
  }, [id, hash, turn]);
  const current = done !== undefined && done.hash === hash && done.turn === turn;
  return { checks: current ? done.checks : { kind: "running" }, again: () => setTurn((n) => n + 1) };
}
