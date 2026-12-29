import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type DecisionSetting, type DecisionViewJson, MANAGER_GATES, type NeedItem } from "../../../../src/web/shared";
import { settingHelp } from "../../../../src/web/shared-settings-help";
import { useActions } from "../../action-dialog";
import { Button, FactList, type FactListProps, TextField } from "../../components";
import { groupOf, kindOf } from "../../decision-groups";
import { RelatedBar } from "../../related";
import { useTrackNames } from "../../track-names";
import { settingHref } from "../settings/areas";
import { DecisionLine, DecisionText, DecisionTexts, type NamedText } from "./DecisionText";
import { EntryExtras } from "./NeedDetail";

/** What became of an answer, for a status line. */
export interface Status {
  readonly text: string;
  readonly error: boolean;
}

/** How long an option takes no click after it appeared: the second half of a double click on what stood there before must not answer. */
const SETTLE_MS = 500;

/** Where the focus goes after the owner's own press. */
type Move = { readonly to: "answer" | "first" } | { readonly to: "option"; readonly id: string };

export interface DecisionDetailProps {
  readonly view: DecisionViewJson;
  /** What GET /now lists that this decision stands for, whose terminal and command it shows. */
  readonly entry: NeedItem | undefined;
  /** The view is the server's newest. False while a decision that left the list is read again: it can then not be answered. */
  readonly current: boolean;
  /** An answer is on its way, to this decision or another. */
  readonly busy: boolean;
  /** The page is open over Tailscale. */
  readonly remote: boolean;
  /** A passkey is registered for this page. */
  readonly passkey: boolean;
  readonly status: Status | undefined;
  /** The note the owner typed here and did not send; undefined for the given answer's. */
  readonly draft: string | undefined;
  readonly onDraft: (note: string) => void;
  /** Given for a decision that can join one signed answer to several trust decisions. */
  readonly select: { readonly selected: boolean; readonly onSelect: (checked: boolean) => void } | undefined;
  /** True once the answer is accepted, false when it is refused, undefined when none was sent. */
  readonly onAnswer: (chosen: string, note: string) => Promise<boolean | undefined>;
  /** Opens the next question, or the first item when no question is left; undefined when there is neither. */
  readonly onNext: (() => void) | undefined;
  /** The decision whose question takes the focus as it shows. */
  readonly arriving: RefObject<string | undefined>;
}

/** The open decision. Mount it with the decision's id as its key. Its texts can hold text from GitHub: DecisionText formats a few things in them, and all else is text. */
export function DecisionDetail({ view, entry, current, busy, remote, passkey, status, draft, onDraft, select, onAnswer, onNext, arriving }: DecisionDetailProps) {
  const d = view.decision;
  const p = d.posted;
  const group = groupOf(view);
  const [changing, setChanging] = useState(false);
  const [move, setMove] = useState<Move>();
  const root = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const block = useRef<HTMLDivElement>(null);
  const questionId = useId();
  // Over Tailscale with no passkey registered for this page, signed answers are given on the localhost page.
  const localhostOnly = remote && !passkey && view.signOnPage;
  const answered = group === "answered" && (!changing || localhostOnly);
  const buttons = group !== "past" && !answered && !localhostOnly;
  const note = draft ?? d.answer?.note ?? "";

  const ready = useRef(false);
  useLayoutEffect(() => {
    ready.current = false;
    if (!buttons) return;
    const timer = setTimeout(() => (ready.current = true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [buttons, d.digest]);

  useEffect(() => {
    if (arriving.current !== p.id) return;
    arriving.current = undefined;
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "nearest" });
  }, [arriving, p.id]);

  // `move` is set only after a press here, so an update never takes the focus.
  useLayoutEffect(() => {
    if (move === undefined) return;
    const options = [...(root.current?.querySelectorAll<HTMLElement>("button[data-option]") ?? [])];
    if (move.to === "option") options.find((o) => o.dataset.option === move.id)?.focus();
    else if (move.to === "first") options[0]?.focus();
    // Without the block, the decision was acted on before the page read it again.
    else (block.current ?? heading.current)?.focus();
  }, [move]);

  const press = async (chosen: string) => {
    if (!ready.current) return;
    const accepted = await onAnswer(chosen, note);
    if (accepted === undefined) return;
    if (accepted) setChanging(false);
    setMove(accepted ? { to: "answer" } : { to: "option", id: chosen });
  };

  const nextButton = onNext !== undefined && (
    <Button variant="secondary" disabled={!current} onClick={onNext}>
      Next question
    </Button>
  );

  // A DecisionText that is added or moved in here, in Options, Checked or factsOf has its place in formattedTexts too.
  return (
    <DecisionTexts texts={formattedTexts(view, !answered)}>
      <article ref={root} className="inbox-decision" aria-labelledby={questionId} data-decision={p.id}>
        <About view={view} />
        <h2 ref={heading} id={questionId} className="inbox-question" tabIndex={-1}>
          <DecisionLine text={p.question} />
        </h2>
        <DecisionText name="why" className="inbox-why" text={p.why} />
        {answered ? (
          <div ref={block} className="inbox-answer" role="group" aria-label="Your answer" tabIndex={-1}>
            <p>
              You answered: <strong>{labelOf(view, d.answer?.chosen)}</strong>
            </p>
            {view.signature.state === "signed" && <p>Signed with your passkey.</p>}
            {d.answer?.note && <p>Note: {d.answer.note}</p>}
            <p className="muted">{p.session === "clerk" ? "The clerk acts on it now, or on its next run, within about 10 minutes." : `${p.session} acts on it when it next looks.`}</p>
            <div className="inbox-buttons">
              {!localhostOnly && (
                <Button
                  variant="secondary"
                  disabled={busy || !current}
                  onClick={() => {
                    setChanging(true);
                    setMove({ to: "first" });
                  }}
                >
                  Change answer
                </Button>
              )}
              {nextButton}
            </div>
          </div>
        ) : (
          <>
            {group === "open" && d.answer !== undefined && <p>This answer is not signed, so nobody acts on it yet.</p>}
            <Options view={view} buttons={buttons} disabled={busy || !current} onPress={(id) => void press(id)} />
            {group !== "past" && localhostOnly && (
              <p className="notice">This answer needs your passkey. Register one for this page (above), or give it on the localhost page of the machine Klyro runs on.</p>
            )}
            {buttons ? (
              <TextField multiline label="Note for the session" placeholder="Optional" className="inbox-note" value={note} onChange={(e) => onDraft(e.target.value)} />
            ) : (
              d.answer?.note && <p>Note: {d.answer.note}</p>
            )}
            {buttons && group === "answered" && (
              <Button
                variant="secondary"
                disabled={busy || !current}
                onClick={() => {
                  setChanging(false);
                  setMove({ to: "answer" });
                }}
              >
                Keep this answer
              </Button>
            )}
            {d.acted !== undefined && <p>Acted on {new Date(d.acted.at).toLocaleString()}</p>}
            {d.withdrawn !== undefined && <DecisionText name="withdrawn" className="inbox-reason" before="Withdrawn:" text={d.withdrawn.reason} />}
          </>
        )}
        <p className={status?.error ? "status error" : "status"} role="status" aria-live="polite">
          {status?.text ?? ""}
        </p>
        {select !== undefined && (
          <div className="inbox-buttons">
            <label className="toggle inbox-select">
              <input type="checkbox" checked={select.selected} disabled={busy} aria-describedby={questionId} onChange={(e) => select.onSelect(e.target.checked)} /> Select for one signed answer
            </label>
            {select.selected && nextButton}
          </div>
        )}
        <Settings settings={view.settings} />
        <Checked view={view} />
        {entry !== undefined && <EntryExtras entry={entry} />}
        <FactList facts={factsOf(view)} />
        {d.status === "open" &&
          // Over Tailscale the server refuses to withdraw a decision whose answer counts only signed; signOnPage does not matter here.
          (remote && view.needsSignature ? (
            <p className="muted">A decision that needs your passkey is withdrawn only on the localhost page of the machine Klyro runs on.</p>
          ) : (
            <Withdraw id={p.id} disabled={!current} />
          ))}
      </article>
    </DecisionTexts>
  );
}

/** The texts the page shows with all formatting. Their order numbers the commands, so it is the order in which the DecisionText elements stand on the page: move both together (inbox.test.tsx checks it). The options and a withdrawal's reason show only without the block of the given answer. */
function formattedTexts({ decision: d }: DecisionViewJson, optionsShow: boolean): NamedText[] {
  const p = d.posted;
  const texts: NamedText[] = [["why", p.why]];
  if (optionsShow) {
    for (const o of optionsInOrder(p)) {
      if (o.id === p.recommended) texts.push(["recommended", p.recommendedBecause]);
      texts.push([`effect:${o.id}`, o.effect], [`example:${o.id}`, o.example]);
    }
    if (d.withdrawn !== undefined) texts.push(["withdrawn", d.withdrawn.reason]);
  }
  p.evidence.forEach((e, i) => texts.push([`fact:${i}`, e.fact]));
  if (d.blindPick?.state === "done") texts.push(["blind", d.blindPick.reason]);
  return [...texts, ["meanwhile", p.meanwhile]];
}

/** The recommended option first. */
function optionsInOrder({ options, recommended }: DecisionViewJson["decision"]["posted"]) {
  return [...options].sort((a, b) => Number(b.id === recommended) - Number(a.id === recommended));
}

/** An option's label, else its id. */
function labelOf(view: DecisionViewJson, id: string | undefined): string | undefined {
  return view.decision.posted.options.find((o) => o.id === id)?.label ?? id;
}

/** What the decision is about: its kind, and the Related bar, which names the track (or the triage), ticket and PR. Without the bar, this line does. */
function About({ view }: { view: DecisionViewJson }) {
  const p = view.decision.posted;
  const { nameOf } = useTrackNames();
  const related = view.related !== undefined && view.related.length > 0;
  return (
    <div className="inbox-about">
      <p>
        {kindOf(view)}
        {!related && (
          <>
            {" · "}
            {p.triage === true ? (
              "Triage"
            ) : (
              <span className="inbox-track" title={p.track}>
                {nameOf(p.track)}
              </span>
            )}
            {p.ticket !== undefined && ` · ${p.ticket}`}
            {p.pr !== undefined && ` · PR ${p.pr}`}
          </>
        )}
      </p>
      <RelatedBar links={view.related} label={`Related to ${p.id}`} />
    </div>
  );
}

interface OptionsProps {
  view: DecisionViewJson;
  /** Each option is a button; else it is text. */
  buttons: boolean;
  disabled: boolean;
  onPress: (id: string) => void;
}

/** The options, the recommended one first. */
function Options({ view, buttons, disabled, onPress }: OptionsProps) {
  const { posted: p, answer } = view.decision;
  const id = useId();
  return (
    <ul className="inbox-options">
      {optionsInOrder(p).map((o, i) => (
        <li key={o.id}>
          {o.id === answer?.chosen && <p className="inbox-given">Your answer</p>}
          {o.id === p.recommended && <DecisionText name="recommended" className="inbox-recommended" before="Recommended:" text={p.recommendedBecause} />}
          {buttons ? (
            <Button variant={o.id === p.recommended ? "primary" : "secondary"} disabled={disabled} aria-describedby={`${id}-${i}`} data-option={o.id} onClick={() => onPress(o.id)}>
              {view.signOnPage ? "Sign: " : ""}
              {o.label}
            </Button>
          ) : (
            <p className="inbox-label">{o.label}</p>
          )}
          <DecisionText name={`effect:${o.id}`} id={`${id}-${i}`} text={o.effect} />
          <DecisionText name={`example:${o.id}`} className="muted" before="Example:" text={o.example} />
        </li>
      ))}
    </ul>
  );
}

const managerGates: readonly string[] = Object.values(MANAGER_GATES);

/** Links to the settings that can change when Klyro asks this. A key with no help in this page's catalogue is left out. */
function Settings({ settings = [] }: { settings: readonly DecisionSetting[] | undefined }) {
  const known = settings.flatMap(({ key, track }) => {
    const title = settingHelp(key)?.title;
    return title === undefined ? [] : [{ key, track, title }];
  });
  if (known.length === 0) return null;
  return (
    <div className="inbox-settings">
      <p>{known.length === 1 ? "This setting" : "These settings"} can change when Klyro asks this:</p>
      <ul>
        {known.map(({ key, track, title }) => (
          <li key={key}>
            <a href={settingHref(key, track)}>{track === undefined ? title : `${title} (${track})`}</a>
          </li>
        ))}
      </ul>
      {known.some(({ key }) => managerGates.includes(key)) && <p className="muted">It covers a track's managers only: a worker and the triage always ask.</p>}
    </div>
  );
}

/** The facts with their sources, and the second, blind pick. */
function Checked({ view }: { view: DecisionViewJson }) {
  const { posted: p, blindPick: blind } = view.decision;
  return (
    <>
      <h3>What Klyro checked</h3>
      <ul className="inbox-checked">
        {p.evidence.map((e, i) => (
          <li key={i}>
            <DecisionText
              name={`fact:${i}`}
              text={e.fact}
              after={
                <span className="muted">
                  (<DecisionLine text={e.source} />)
                </span>
              }
            />
          </li>
        ))}
      </ul>
      {blind?.state === "done" && (
        <DecisionText
          name="blind"
          className="inbox-reason"
          before={`The second, blind pick ${blind.picked === p.recommended ? "agrees with" : "differs from"} the recommendation: ${labelOf(view, blind.picked)}.`}
          text={blind.reason}
        />
      )}
      {blind?.state === "pending" && <p className="muted">The second, blind pick is still running.</p>}
      {blind?.state === "failed" && <p className="muted">The second pick failed: {blind.error}</p>}
    </>
  );
}

function factsOf({ decision: d, signOnPage }: DecisionViewJson): FactListProps["facts"] {
  const p = d.posted;
  const facts: Array<{ label: string; value: ReactNode }> = [
    { label: "Asked by", value: p.session },
    { label: "Asked", value: new Date(d.postedAt).toLocaleString() },
    { label: "Meanwhile", value: <DecisionText name="meanwhile" text={p.meanwhile} /> },
  ];
  if (p.askFirst !== undefined) facts.push({ label: "Asks first", value: signOnPage ? `${p.askFirst}, needs your passkey` : p.askFirst });
  if (p.important) facts.push({ label: "Important", value: "Yes, so a second agent is asked too" });
  return facts;
}

/** Takes an open decision back, as `klyro decision withdraw` does; a late answer is then refused. */
function Withdraw({ id, disabled }: { id: string; disabled: boolean }) {
  const { ask } = useActions();
  return (
    <Button
      variant="secondary"
      disabled={disabled}
      onClick={() =>
        ask({
          title: `Withdraw ${id}?`,
          text: "The session that asked finds it withdrawn, and an answer given later is refused.",
          fields: [{ name: "reason", label: "Why it is no longer needed", type: "text" }],
          build: (v) => (typeof v.reason === "string" && v.reason.trim() !== "" ? { kind: "decision-withdraw", id, reason: v.reason.trim() } : undefined),
          runLabel: "Withdraw",
        })
      }
    >
      Withdraw
    </Button>
  );
}
