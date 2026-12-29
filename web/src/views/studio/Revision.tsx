import type { ReactNode } from "react";
import type { DraftAnswer, DraftContentView, DraftTicketView } from "../../../../src/web/shared";
import { visibleText } from "../../visible-text";

/** One text of the draft, in a block that nothing of Klyro's own uses, so that no text can pose as a part of the page. A span, so that a heading can hold it. */
export function DraftText({ children }: { children: string }) {
  return <span className="studio-text">{visibleText(children)}</span>;
}

const NONE = <span className="muted">None</span>;

const textOrNone = (text: string): ReactNode => (text === "" ? NONE : <DraftText>{text}</DraftText>);

/** Texts as a list, one block each. */
export function DraftTexts({ texts }: { texts: readonly string[] }) {
  if (texts.length === 0) return NONE;
  return (
    <ul className="studio-list">
      {texts.map((text, i) => (
        <li key={i}>
          <DraftText>{text}</DraftText>
        </li>
      ))}
    </ul>
  );
}

/** A field: Klyro's own label, and what it holds under it. */
type Field = readonly [label: string, value: ReactNode];

function Fields({ fields }: { fields: readonly Field[] }) {
  return (
    <dl className="studio-fields">
      {fields.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Items that have fields of their own, each under its kind and its number. */
function items<T>(kind: string, all: readonly T[], fieldsOf: (item: T) => readonly Field[]): ReactNode {
  if (all.length === 0) return NONE;
  return (
    <ul className="studio-items">
      {all.map((item, i) => (
        <li key={i}>
          <p className="studio-item">{`${kind} ${i + 1}`}</p>
          <Fields fields={fieldsOf(item)} />
        </li>
      ))}
    </ul>
  );
}

/**
 * Every field of the plan but its tickets. The type asks for each field by name, so one added to the
 * content does not compile until it is shown here.
 */
function planFields(content: DraftContentView): readonly Field[] {
  const fields: Readonly<Record<Exclude<keyof DraftContentView, "tickets">, Field>> = {
    title: ["Title", textOrNone(content.title)],
    objective: ["Objective", textOrNone(content.objective)],
    background: ["Background", textOrNone(content.background)],
    approach: ["Approach", textOrNone(content.approach)],
    requirements: ["Requirements", items("Requirement", content.requirements, (r) => [["Id", textOrNone(r.id)], ["Text", textOrNone(r.text)]])],
    nonGoals: ["Out of scope of the track", <DraftTexts texts={content.nonGoals} />],
    assumptions: ["Assumptions", <DraftTexts texts={content.assumptions} />],
    repositories: ["Repositories to change", <DraftTexts texts={content.repositories} />],
    references: ["Repositories only read", <DraftTexts texts={content.references} />],
    decisions: [
      "Decisions",
      items("Decision", content.decisions, (d) => [
        ["What was decided", textOrNone(d.decision)],
        ["Reason", textOrNone(d.reason)],
        ["Alternatives", items("Alternative", d.alternatives, (a) => [["Option", textOrNone(a.option)], ["Why not", textOrNone(a.whyNot)]])],
      ]),
    ],
    risks: ["Risks", items("Risk", content.risks, (r) => [["What can go wrong", textOrNone(r.risk)], ["Mitigation", textOrNone(r.mitigation)]])],
    openQuestions: ["Open questions", items("Question", content.openQuestions, (q) => [["What is asked", textOrNone(q.question)], ["Blocks the plan", q.blocking ? "Yes" : "No"]])],
    evidence: [
      "Evidence",
      items("Evidence", content.evidence, (e) => [
        ["Repository", textOrNone(e.repository)],
        ["Commit", textOrNone(e.commit)],
        ["Path", textOrNone(e.path)],
        ["Line", e.line === undefined ? NONE : String(e.line)],
        ["Note", textOrNone(e.note)],
      ]),
    ],
  };
  return Object.values(fields);
}

/** Every field of a ticket, held to its type as `planFields` is. */
function ticketFields(ticket: DraftTicketView): readonly Field[] {
  const fields: Readonly<Record<keyof DraftTicketView, Field>> = {
    title: ["Title", textOrNone(ticket.title)],
    id: ["Id", textOrNone(ticket.id)],
    repository: ["Repository", textOrNone(ticket.repository)],
    problem: ["Problem", textOrNone(ticket.problem)],
    outcome: ["Outcome", textOrNone(ticket.outcome)],
    acceptance: ["Acceptance", <DraftTexts texts={ticket.acceptance} />],
    outOfScope: ["Out of scope of the ticket", <DraftTexts texts={ticket.outOfScope} />],
    covers: ["Covers the requirements", <DraftTexts texts={ticket.covers} />],
    dependsOn: ["Waits for the tickets", <DraftTexts texts={ticket.dependsOn} />],
  };
  return Object.values(fields);
}

/** A time as this browser writes it, whose own no-break spaces are no text of the draft, and exactly as it is stored. */
function when(iso: string): string {
  const at = new Date(iso);
  const words = Number.isNaN(at.getTime()) ? "" : `${at.toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" })}, `;
  return `${words}${visibleText(iso)}`;
}

/** The whole revision that is signed: every field open, under its own label, with nothing cut or folded. */
export function WholeRevision({ revision }: { revision: DraftAnswer["revision"] }) {
  const { number, hash, at, author, summary, content } = revision;
  return (
    <section className="studio-whole" aria-label="The whole revision">
      <h2>The whole revision</h2>
      <p>This is all that you sign. A character that shows nothing by itself stands here as its code, such as \u200b.</p>
      <Fields
        fields={[
          ["Revision", String(number)],
          ["Hash, sha256", <span className="studio-hash">{visibleText(hash)}</span>],
          ["Written", when(at)],
          ["Author", author.kind === "owner" ? "You" : <>A session of Klyro's, named <DraftText>{author.session}</DraftText></>],
          ["Summary", textOrNone(summary)],
        ]}
      />
      <h3>The plan</h3>
      <Fields fields={planFields(content)} />
      <h3>{content.tickets.length === 0 ? "No tickets" : "The tickets"}</h3>
      {content.tickets.map((ticket, i) => (
        <section key={i} className="studio-ticket" aria-label={`Ticket ${i + 1}`}>
          <h4>{`Ticket ${i + 1}`}</h4>
          <Fields fields={ticketFields(ticket)} />
        </section>
      ))}
    </section>
  );
}
