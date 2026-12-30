import { type ReactNode, useEffect, useRef, useState } from "react";
import { DRAFT_ID } from "../../../../src/drafts/shared-rules";
import type { DraftAnswer, DraftProblemView } from "../../../../src/web/shared";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";
import { ApiError, apiOrNoAnswer, read } from "../../api";
import { Button, ErrorState, LoadingState } from "../../components";
import { PromptError, signWithPasskey } from "../../passkey";
import { usePoll } from "../../usePoll";
import { visibleReason, visibleText } from "../../visible-text";
import { DRAFT_NOT_APPROVED, draftFailure, isDraft } from "../../draft-api";
import { DraftText, DraftTexts, WholeRevision } from "./Revision";
import { type Checks, useChecks } from "./use-checks";
import "./studio.css";

/** The page where the owner reads the newest revision of a draft, and signs exactly that one or sends it back (SPEC.md "Approving a draft"). */
export function Approval({ id }: { id: string }) {
  return DRAFT_ID.test(id) ? <Draft id={id} /> : <NoDraft />;
}

function NoDraft() {
  return (
    <section className="view">
      <h1>There is no such draft</h1>
      <p>Klyro has no draft with the id in this address.</p>
    </section>
  );
}

/** The one answer the page shows, whole. A newer revision waits in `newest` until the owner asks for it; of that one the page says only the number. */
interface Held {
  /** The poll's answer that was taken last. */
  readonly seen?: DraftAnswer;
  readonly shown?: DraftAnswer;
  readonly newest?: DraftAnswer | undefined;
}

function take(held: Held, answer: DraftAnswer): Held {
  if (held.shown === undefined || held.shown.revision.hash === answer.revision.hash) return { ...held, shown: answer, newest: undefined };
  return { ...held, newest: answer };
}

/** What a press of Sign came to. */
interface Outcome {
  readonly approved: boolean;
  readonly text: string;
}

interface Challenge {
  readonly options: unknown;
  readonly content: { readonly draft: string; readonly revision: number; readonly hash: string; readonly at: string };
}
const isChallenge = (data: Partial<Challenge>): boolean => typeof data.content === "object" && data.content !== null && data.options !== undefined;

/** Why no passkey signed, in words. */
function promptFailure(error: unknown): string {
  if (error instanceof PromptError && error.dismissed) return "the passkey prompt was closed or timed out";
  return visibleReason(error);
}

function Draft({ id }: { id: string }) {
  const { remote, ask, close } = useActions();
  const path = `/api/drafts/${id}`;
  const [held, setHeld] = useState<Held>({});
  const { shown, newest } = held;
  /** What the page shows now, for what comes after a wait. */
  const now = useRef(held);
  now.current = held;
  const load = async (): Promise<DraftAnswer | "missing"> => {
    let answer: Partial<DraftAnswer>;
    try {
      answer = await read<Partial<DraftAnswer>>(path);
    } catch (e) {
      // Later, a revision that is on the page stays there.
      if (e instanceof ApiError && e.fromKlyro && e.status === 404 && now.current.shown === undefined) return "missing";
      throw e;
    }
    if (!isDraft(answer, id)) throw new Error("the answer was not Klyro's");
    return answer;
  };
  const { data, error, reload } = usePoll(load, 60_000, { on: ["drafts"] });
  // During the render, so that no answer shows for a moment beside the one before it.
  if (data !== undefined && data !== "missing" && data !== held.seen) setHeld({ ...take(held, data), seen: data });

  const { checks, again } = useChecks(id, shown?.revision.hash, () => void reload());
  const [doing, setDoing] = useState<string>();
  const [outcome, setOutcome] = useState<Outcome>();
  const busy = useRef(false);
  const mounted = useRef(false);
  const closing = useRef(close);
  closing.current = close;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // A dialog about this draft goes with it.
      closing.current();
    };
  }, []);

  const heading = useRef<HTMLHeadingElement>(null);
  const said = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The button that was pressed may be gone.
    if (outcome !== undefined) said.current?.focus();
  }, [outcome]);

  if (shown === undefined) {
    if (data === "missing") return <NoDraft />;
    return (
      <section className="view">
        <h1>Approve a draft</h1>
        {error === undefined ? <LoadingState label="Loading the draft…" /> : <ErrorState title="The draft could not be read" message={visibleText(error)} onRetry={() => void reload()} />}
      </section>
    );
  }

  const { state, revision, approval } = shown;
  const { number, hash, content } = revision;

  const showNewest = () => {
    if (newest === undefined) return;
    setHeld({ ...held, shown: newest, newest: undefined });
    setOutcome(undefined);
    scrollTo(0, 0);
    heading.current?.focus();
  };

  const sign = async () => {
    if (busy.current) return;
    busy.current = true;
    setOutcome(undefined);
    const end = (next: Outcome) => {
      if (!mounted.current) return;
      setOutcome(next);
      void reload();
    };
    try {
      let signed: Challenge["content"];
      let assertion: unknown;
      try {
        setDoing("Asking for what your passkey signs…");
        const challenge = await apiOrNoAnswer<Challenge>(`${path}/approve/challenge`, { hash }, isChallenge);
        signed = challenge.content;
        if (signed.draft !== id || signed.revision !== number || signed.hash !== hash) throw new Error("Klyro asked to sign another revision than the one on this page");
        if (!mounted.current) return;
        if (now.current.newest !== undefined) throw new Error("the draft got a newer revision");
        setDoing("Waiting for your passkey…");
        assertion = await signWithPasskey(challenge.options);
      } catch (e) {
        return end({ approved: false, text: `${DRAFT_NOT_APPROVED.nothing}: ${promptFailure(e)}` });
      }
      if (!mounted.current) return;
      setDoing("Sending your approval…");
      try {
        const answer = await apiOrNoAnswer<DraftAnswer>(`${path}/approve`, { revision: signed.revision, hash: signed.hash, at: signed.at, assertion }, (d) => isDraft(d, id));
        setHeld((h) => take(h, answer));
      } catch (e) {
        return end({ approved: false, text: draftFailure(DRAFT_NOT_APPROVED, e) });
      }
      end({ approved: true, text: `You approved revision ${number}.` });
    } finally {
      busy.current = false;
      setDoing(undefined);
    }
  };

  const signable = state === "in-review" || (state === "approved" && approval?.counts !== true);
  const offersSign = newest === undefined && signable && !remote;
  const standing = standingOf(shown, newest);
  return (
    <section className="view">
      <div className="studio-approve">
        <h1 ref={heading} tabIndex={-1}>
          Approve this draft? <DraftText>{content.title}</DraftText>
        </h1>
        <p className="studio-standing">{standing}</p>
        {error !== undefined && <ErrorState title="This page may be out of date" message={`The draft could not be read again: ${visibleText(error)}`} onRetry={() => void reload()} />}

        <section>
          <h2>Objective</h2>
          {content.objective === "" ? <p className="muted">None</p> : <DraftText>{content.objective}</DraftText>}
        </section>
        <Tickets content={content} />
        <section>
          <h2>Out of scope</h2>
          <DraftTexts texts={content.nonGoals} />
        </section>
        <ChecksPart checks={checks} onAgain={again} />
        {approval !== undefined && <Changes approval={approval} />}
        <WholeRevision key={hash} revision={revision} />

        <div className="studio-sign">
          {offersSign && <SignWaits checks={checks} stale={error !== undefined} />}
          {remote && newest === undefined && signable && <p>Approve it on Klyro's Mac: only the passkey there can sign it, on the page at localhost.</p>}
          {!signable && newest === undefined && <p>{standing}</p>}
          {newest !== undefined && <p>{newerLine(newest)}</p>}
          <div ref={said} tabIndex={-1} className="studio-said">
            {outcome !== undefined && (outcome.approved ? <p role="status">{outcome.text}</p> : <p role="alert">{outcome.text}</p>)}
            {doing !== undefined && <p role="status">{doing}</p>}
          </div>
          <div className="studio-actions">
            {newest !== undefined && <Button onClick={showNewest}>{`Show revision ${newest.revision.number}`}</Button>}
            {offersSign && (
              <Button busy={doing !== undefined} disabled={checks.kind !== "answered" || error !== undefined} onClick={() => void sign()}>
                {`Sign and approve revision ${number}`}
              </Button>
            )}
            {newest === undefined && state === "in-review" && (
              <Button variant="secondary" disabled={doing !== undefined} onClick={() => ask(specs.draftReturn(id, number, hash))}>
                Send back
              </Button>
            )}
          </div>
          <p className="muted small">
            Your passkey signs this revision only. If the draft changes first, nothing is signed. In a terminal, <code>klyro draft approve {id}</code> prints a summary and the address of this page.
          </p>
        </div>
      </div>
    </section>
  );
}

const newerLine = (newest: DraftAnswer): string => `Revision ${newest.revision.number} is newer than the one on this page, so this one cannot be signed.`;

/** Which revision this is, and what is true of it now. */
function standingOf({ state, revision: { number }, approval }: DraftAnswer, newest: DraftAnswer | undefined): string {
  const which = `This is revision ${number}.`;
  if (newest !== undefined) return `${which} ${newerLine(newest)}`;
  switch (state) {
    case "in-review":
      return `${which} It is in review and waits for your approval.`;
    case "approved":
      if (approval?.counts === true) return `${which} It is approved, and the approval counts, so there is nothing to sign.`;
      return `${which} It was approved, but the approval does not count: ${approval?.why === undefined ? "none is on record" : visibleText(approval.why)}. You can sign it again.`;
    case "draft":
      return `${which} It is not in review, so it cannot be approved: its author asks for a review first.`;
    case "published":
      return `${which} The draft is published, so there is nothing to approve.`;
    case "abandoned":
      return `${which} The draft was abandoned, so it cannot be approved.`;
  }
}

/** Why the Sign button is off, while it is. */
function SignWaits({ checks, stale }: { checks: Checks; stale: boolean }) {
  if (stale) return <p>You can sign once the draft was read again.</p>;
  if (checks.kind === "running") return <p>You can sign once the checks have answered.</p>;
  if (checks.kind === "failed") return <p>You can sign once the checks have answered. They could not be read: press “Check again” above.</p>;
  return null;
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The tickets under the repository each is for, then the repositories that are only read. */
function Tickets({ content: { tickets, repositories, references } }: { content: DraftAnswer["revision"]["content"] }) {
  // One that is not in the draft's list to change is an error of the draft, and shows all the same.
  const others = tickets.map((t) => t.repository).filter((name, i, all) => !repositories.some((r) => same(r, name)) && all.findIndex((n) => same(n, name)) === i);
  const of = (name: string) => tickets.filter((t) => same(t.repository, name));
  const group = (name: string, i: number, note: string): ReactNode => (
    <li key={`${note} ${i}`}>
      <DraftText>{name}</DraftText>
      <p>{`${count(of(name).length, "ticket", "tickets")}${note}`}</p>
      {of(name).length > 0 && <DraftTexts texts={of(name).map((t) => t.title)} />}
    </li>
  );
  return (
    <section>
      <h2>{`${count(tickets.length, "ticket", "tickets")} in ${count(repositories.length + others.length, "repository", "repositories")}`}</h2>
      <ul className="studio-items">
        {repositories.map((name, i) => group(name, i, ""))}
        {others.map((name, i) => group(name, i, ", though the draft does not list this repository as one to change"))}
        {references.map((name, i) => (
          <li key={`read ${i}`}>
            <DraftText>{name}</DraftText>
            <p>{of(name).length === 0 ? "Only read: it gets no tickets" : "Listed as only read"}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ChecksPart({ checks, onAgain }: { checks: Checks; onAgain: () => void }) {
  return (
    <section>
      <h2>{checksHeading(checks)}</h2>
      {checks.kind === "running" && <LoadingState label="Klyro checks this revision. It can take a minute." />}
      {checks.kind === "failed" && <p role="alert">{checks.why}</p>}
      {checks.kind === "answered" && (
        <>
          <Problems word="Error" problems={checks.answer.errors} bad />
          <Problems word="Could not run" problems={checks.answer.notRun} bad />
          <Problems word="Warning" problems={checks.answer.warnings} />
        </>
      )}
      <Button variant="secondary" disabled={checks.kind === "running"} onClick={onAgain}>
        Check again
      </Button>
    </section>
  );
}

function checksHeading(checks: Checks): string {
  if (checks.kind === "running") return "The checks run";
  if (checks.kind === "failed") return "The checks could not be read";
  const { errors, notRun, warnings } = checks.answer;
  const found = [
    ...(errors.length > 0 ? [count(errors.length, "error", "errors")] : []),
    ...(notRun.length > 0 ? [count(notRun.length, "check could not run", "checks could not run")] : []),
    ...(warnings.length > 0 ? [count(warnings.length, "warning", "warnings")] : []),
  ];
  return found.length === 0 ? "The checks found nothing" : `The checks: ${found.join(", ")}`;
}

function Problems({ word, problems, bad = false }: { word: string; problems: readonly DraftProblemView[]; bad?: boolean }) {
  return problems.map(({ where, message }, i) => (
    <p key={i} className={bad ? "studio-check studio-check-bad" : "studio-check"}>
      <strong>{word}</strong> in {visibleText(where)}: {visibleText(message)}
    </p>
  ));
}

function Changes({ approval: { revision, changes } }: { approval: NonNullable<DraftAnswer["approval"]> }) {
  return (
    <section>
      <h2>{`Since you approved revision ${revision}`}</h2>
      {changes === undefined ? <p>Klyro could not work out what changed since revision {revision}.</p> : changes.length === 0 ? <p>Nothing changed since revision {revision}.</p> : <DraftTexts texts={changes} />}
    </section>
  );
}
