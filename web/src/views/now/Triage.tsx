import { type ReactNode, useId } from "react";
import type { NowView, TriagePull, TriageStandingName } from "../../../../src/web/shared";
import { ErrorState } from "../../components";
import { Numbers } from "./Numbers";
import { pullNumbers } from "./ticket-state";

export interface TriageProps {
  /** Undefined where the triage has no pull request, and then nothing shows. */
  readonly triage: NowView["triage"];
  /** The pull requests to show, in this order; all of them when left out. */
  readonly shown?: readonly TriagePull[] | undefined;
}

const NAME = "Triage";
const ABOUT = "Klyro's own fixes, on no track";

const WORDS: Readonly<Record<TriageStandingName, string>> = {
  "not-followed": "Klyro does not follow it",
  draft: "Draft",
  held: "On hold",
  conflict: "Conflicts with its base branch",
  "checks-failed": "Checks failed",
  changes: "Review asks for changes",
  "checks-running": "Checks run",
  waiting: "In review",
  ready: "Ready to merge",
};

/** A server newer than the page can send a standing it does not know. */
const wordsOf = (standing: string | undefined, unread: boolean): string => {
  if (standing !== undefined && Object.hasOwn(WORDS, standing)) return WORDS[standing as TriageStandingName];
  return unread ? "Not known" : "Not checked yet";
};

/** The triage's pull requests on a wide window: a block of their own under the tracks'. */
export function TriageBlock({ triage, shown }: TriageProps) {
  const id = useId();
  if (triage === undefined) return null;
  return (
    <article className="now-board track-block" aria-labelledby={id}>
      <header className="now-track">
        <h2 id={id}>{NAME}</h2>
        <About triage={triage} />
      </header>
      <div className="now-stages now-triage">
        <Pulls triage={triage} shown={shown} />
      </div>
    </article>
  );
}

/** The same on a phone: a group after the stages. */
export function TriageGroup({ triage, shown }: TriageProps) {
  const id = useId();
  if (triage === undefined) return null;
  return (
    <section className="now-stage now-triage" aria-labelledby={id}>
      <h2 id={id}>
        {NAME}
        {triage.error === undefined && <> <span className="now-number">{(shown ?? triage.pulls).length}</span></>}
      </h2>
      <About triage={triage} />
      <Pulls triage={triage} shown={shown} />
    </section>
  );
}

/** What the block is, and that nothing is known of where its pull requests stand while that cannot be read. */
function About({ triage }: { readonly triage: NonNullable<NowView["triage"]> }) {
  return (
    <>
      <p className="muted">{ABOUT}</p>
      {triage.standingError !== undefined && <p>{triage.standingError}</p>}
    </>
  );
}

function Pulls({ triage, shown = triage.pulls }: { readonly triage: NonNullable<NowView["triage"]>; readonly shown: TriageProps["shown"] }): ReactNode {
  if (triage.error !== undefined) return <ErrorState title="Could not list the pull requests" message={triage.error} />;
  // Over all of them, so that a search does not change what a card says.
  const all = pullNumbers(triage.pulls);
  const numbers = new Map(triage.pulls.map((pull, i) => [pull.ref, all[i]]));
  return shown.map((pull) => <Pull key={pull.ref} pull={pull} number={numbers.get(pull.ref)} unread={triage.standingError !== undefined} />);
}

/** A pull request's card: its title, where it stands and its number, a link to it on GitHub. */
function Pull({ pull, number, unread }: { readonly pull: TriagePull; readonly number: string | undefined; readonly unread: boolean }) {
  const needs = pull.needsYou === true;
  return (
    <a className={needs ? "now-ticket now-ticket-needs" : "now-ticket"} href={pull.url} title={pull.ref} target="_blank" rel="noreferrer">
      <span className="now-ticket-title">{pull.title ?? pull.ref}</span>{" "}
      <span className="now-ticket-state">
        {needs && "Needs you: "}
        {wordsOf(pull.standing, unread)}
      </span>
      <Numbers {...(number !== undefined ? { pull: number } : {})} />
    </a>
  );
}
