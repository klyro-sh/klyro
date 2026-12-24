import { type FormEvent, useEffect, useRef, useState } from "react";
import type { CommandResult } from "../../../src/web/shared-actions";
import type { MemoryFactRow, MemoryRetireChallenge, MemoryRulingChallenge, MemoryRulingResult, MemoryView } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { Button, Checkbox, Dialog, EmptyState, ErrorState, FactList, LoadingState, Select, TextField } from "../components";
import { type DayPlace, dayOf, fullDay } from "../day";
import { signWithPasskey } from "../passkey";
import { usePoll } from "../usePoll";
import "./memory.css";

/** The address the page reads: the repo, the words and "Retired" it was asked for. */
export function memoryQuery(repo: string | undefined, words: string, all: boolean): string {
  const params = new URLSearchParams();
  if (repo !== undefined) params.set("repo", repo);
  if (words !== "") params.set("words", words);
  if (all) params.set("all", "1");
  const query = params.toString();
  return query === "" ? "/api/memory" : `/api/memory?${query}`;
}

/** How long the page waits after the last key before it asks for the words. */
const TYPING_MS = 300;
/** What the page asks for before the owner changes the filter. */
const FIRST_QUERY = memoryQuery(undefined, "", false);

/** One answer, with the filter it was asked with: the page may already ask for another. */
interface Answer {
  readonly view: MemoryView;
  readonly query: string;
  readonly repo: string | undefined;
  readonly words: string;
}

const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

/** The quiet line under a fact's text: when it was signed, saved or retired, and how often it was seen. */
export function factLine(row: MemoryFactRow, now: Date, place: DayPlace = {}): string {
  if (row.retired !== undefined) return `Retired ${dayOf(row.retired.at, now, place)} by ${row.retired.by}: ${row.retired.reason}`;
  const since = row.ruling !== undefined ? `Signed ${dayOf(row.ruling.at, now, place)}` : `Saved ${dayOf(row.savedAt, now, place)}`;
  return `${since}, seen ${times(row.seen)}`;
}

function emptyText(answer: Answer): string {
  return answer.words !== "" ? "No fact matches that. Try fewer words." : `No facts for ${answer.view.repo ?? ""}.`;
}

/** What a screen reader hears after the filter changed, since the focus stays in the field. An error is an alert of its own. */
function filterResult(answer: Answer | undefined): string {
  if (answer === undefined || answer.query === FIRST_QUERY || answer.view.repo === undefined || answer.view.error !== undefined) return "";
  const count = answer.view.facts.length;
  return count === 0 ? emptyText(answer) : count === 1 ? "One fact" : `${count} facts`;
}

/**
 * What sessions know about each repo: the owner's rulings, then the facts
 * sessions saved with `klyro remember`, filtered as `klyro recall` filters
 * them, with Retire on each live one: the same code as `klyro forget`.
 * Sessions wrote every fact, so each is shown only as text.
 */
export function Memory() {
  const { ask } = useActions();
  const [repo, setRepo] = useState<string>();
  const [typed, setTyped] = useState("");
  const [words, setWords] = useState("");
  const [all, setAll] = useState(false);
  const query = memoryQuery(repo, words, all);
  // No event reports a new fact, so the page reads again on a slow timer, on each change of the filter, and after a retire.
  const polled = usePoll<Answer>(async () => ({ view: await api<MemoryView>(query), query, repo, words }), 300_000, { on: [], always: true, key: query });
  const answer = polled.data;
  const data = answer?.view;

  // The repo shown stays the one asked for once the owner filters, even when the server picked it.
  const shown = repo ?? data?.repo;
  // How often the owner picked a repo: a challenge asked for before a pick is dropped, even when they come back.
  const picks = useRef(0);
  // Every change of the filter also takes the words typed so far, so none are dropped unseen.
  const filter = (change: { readonly repo?: string; readonly all?: boolean } = {}) => {
    const next = typed.trim();
    if (next === words && change.repo === undefined && change.all === undefined) return;
    if (change.repo !== undefined) picks.current += 1;
    setRepo(change.repo ?? shown);
    setWords(next);
    if (change.all !== undefined) setAll(change.all);
  };
  // The timer below calls the filter of the newest render, not of the one that started it.
  const filterNow = useRef(filter);
  filterNow.current = filter;
  const waiting = typed.trim() !== words;
  // Once the words are asked for, on Enter or with another filter, `waiting` ends and takes the timer with it.
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => filterNow.current(), TYPING_MS);
    return () => clearTimeout(timer);
  }, [typed, waiting]);

  const readable = data?.repo !== undefined && data.error === undefined ? data.repo : undefined;
  // Another repo is picked and its answer is not here yet: the list shown is the old one's, so nothing acts on it.
  const pending = answer !== undefined && shown !== (answer.repo ?? answer.view.repo);
  const acting = pending ? undefined : readable;
  const actingNow = useRef(acting);
  actingNow.current = acting;

  // The form belongs to the repo it was opened for, and closes for good when the page leaves it.
  const [formRepo, setFormRepo] = useState<string>();
  if (formRepo !== undefined && formRepo !== acting) setFormRepo(undefined);
  const formOpen = formRepo !== undefined && formRepo === acting;
  const [signing, setSigning] = useState<Signing>();
  const [done, setDone] = useState<string>();
  const [failed, setFailed] = useState<string>();

  const head = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const focusNext = useRef<"add" | "field">(undefined);
  // After the commit that closed the form or the dialog: a modal dialog gives its own focus back first.
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = undefined;
    if (target === "add") head.current?.querySelector("button")?.focus();
    if (target === "field") form.current?.querySelector("input")?.focus();
  });
  const closeForm = () => {
    focusNext.current = "add";
    setFormRepo(undefined);
  };
  // One dialog at a time: a challenge that arrives while another is shown is dropped, not swapped in under the owner's eyes.
  const show = (next: Signing) => setSigning((open) => open ?? next);

  const retire = (row: MemoryFactRow) => {
    if (acting === undefined) return;
    if (row.ruling !== undefined) {
      show({ kind: "retire-reason", repo: acting, row });
      return;
    }
    ask({
      title: `Retire ${row.id}`,
      text: `“${row.text}”`,
      fields: [{ name: "reason", label: "Why it no longer holds", type: "textarea" }],
      build: (v) => {
        const reason = typeof v.reason === "string" ? v.reason.trim() : "";
        return reason !== "" ? { kind: "memory-forget", repo: acting, id: row.id, reason } : undefined;
      },
      runLabel: "Retire",
    });
  };
  // Make ruling asks for the content of this fact at once: there is nothing to type.
  const makeRuling = async (row: MemoryFactRow) => {
    if (acting === undefined) return;
    setFailed(undefined);
    const picked = picks.current;
    try {
      const challenge = await api<MemoryRulingChallenge>("/api/memory/ruling/challenge", { repo: acting, text: row.text });
      if (picks.current === picked && actingNow.current === acting) show({ kind: "ruling", challenge, typed: false });
    } catch (e) {
      setFailed((e as Error).message);
    }
  };

  return (
    <section className="view">
      <div className="view-head" ref={head}>
        <h1>Memory</h1>
        {readable !== undefined && (
          <Button aria-expanded={formOpen} disabled={pending} onClick={() => (formOpen ? closeForm() : setFormRepo(acting))}>
            Add a ruling
          </Button>
        )}
      </div>
      <p className="muted memory-intro">Facts sessions saved, so later ones need not find them again. A ruling is yours: it ranks first, and only you can retire it.</p>
      {formOpen && (
        <div ref={form}>
          <RulingForm repo={formRepo} onClose={closeForm} onChallenge={(challenge) => show({ kind: "ruling", challenge, typed: true })} />
        </div>
      )}
      {polled.error !== undefined && <ErrorState title="Could not load the facts" message={polled.error} onRetry={() => void polled.reload()} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && data.repos.length > 0 && (
        <form
          className="memory-filters"
          onSubmit={(event) => {
            event.preventDefault();
            filter();
          }}
        >
          <Select
            label="Repo"
            value={shown ?? ""}
            options={data.repos.map((r) => ({ value: r.repo, label: "error" in r ? `${r.repo} (cannot be read)` : `${r.repo} (${r.live} live, ${r.retired} retired)` }))}
            onChange={(value) => filter({ repo: value })}
          />
          <TextField label="Search facts" type="search" value={typed} maxLength={200} onChange={(e) => setTyped(e.target.value)} />
          <Checkbox className="memory-retired" label="Retired" checked={all} onChange={(on) => filter({ all: on })} />
        </form>
      )}
      <p className="k-sr-only" role="status">
        {/* Keyed, so the same count for other words is said again. */}
        <span key={answer?.query}>{filterResult(answer)}</span>
      </p>
      {data?.repos.map((r) =>
        "error" in r && r.repo !== data.repo ? (
          <p key={r.repo} className="status error memory-note">
            {r.repo}: {r.error}
          </p>
        ) : null,
      )}
      {data?.error !== undefined && <ErrorState title="Could not read the memory" message={data.error} />}
      {data !== undefined && data.repos.length === 0 && data.error === undefined && <EmptyState title="No facts yet. Sessions save them with klyro remember." />}
      {answer !== undefined && readable !== undefined && (
        <>
          <p className={failed !== undefined ? "status error" : "status"} role="status" aria-live="polite">
            {failed ?? done ?? ""}
          </p>
          {answer.view.facts.length === 0 && <EmptyState title={emptyText(answer)} />}
          <Facts rows={answer.view.facts} disabled={pending} onRetire={retire} onMakeRuling={(row) => void makeRuling(row)} />
        </>
      )}
      {signing !== undefined && (
        <RulingDialog
          signing={signing}
          onClose={() => {
            if (signing.kind === "ruling" && signing.typed) focusNext.current = "field";
            setSigning(undefined);
          }}
          onDone={(text) => {
            if (signing.kind === "ruling") focusNext.current = "add";
            if (signing.kind === "ruling" && signing.typed) setFormRepo(undefined);
            setSigning(undefined);
            setFailed(undefined);
            setDone(text);
            void polled.reload();
          }}
        />
      )}
    </section>
  );
}

/** Where the owner types a new ruling. Its challenge opens the dialog, unless the form closed before the answer came. */
function RulingForm({ repo, onClose, onChallenge }: { repo: string; onClose: () => void; onChallenge: (challenge: MemoryRulingChallenge) => void }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const form = useRef<HTMLFormElement>(null);
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    form.current?.querySelector("input")?.focus();
    return () => {
      open.current = false;
    };
  }, []);
  const text = typed.trim();
  const next = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || text === "") return;
    setBusy(true);
    setError(undefined);
    try {
      const challenge = await api<MemoryRulingChallenge>("/api/memory/ruling/challenge", { repo, text });
      if (open.current) onChallenge(challenge);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form ref={form} className="memory-form" onSubmit={(event) => void next(event)}>
      <TextField label="The ruling, in one short line" value={typed} maxLength={1000} onChange={(e) => setTyped(e.target.value)} />
      {error !== undefined && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="memory-form-actions">
        <Button type="submit" busy={busy} disabled={text === ""}>
          Next
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** One signing step the dialog walks through: the reason the owner types, then the exact content the passkey signs. */
type Signing =
  /** `typed`: the owner typed it in the form, which stays open behind the dialog. */
  | { readonly kind: "ruling"; readonly challenge: MemoryRulingChallenge; readonly typed: boolean }
  | { readonly kind: "retire-reason"; readonly repo: string; readonly row: MemoryFactRow }
  | { readonly kind: "retire"; readonly challenge: MemoryRetireChallenge };

/**
 * Owner rulings: Add a ruling and Make ruling ask the server for the exact
 * content first; this shows it, and only then opens the passkey prompt. Retire
 * on a ruling does the same for its reason. The server checks the signature.
 */
function RulingDialog({ signing, onClose, onDone }: { signing: Signing; onClose: () => void; onDone: (text: string) => void }) {
  const [step, setStep] = useState<Signing>(signing);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const prepare = () =>
    run(async () => {
      const text = typed.trim();
      if (text === "") return;
      if (step.kind === "retire-reason") {
        setStep({ kind: "retire", challenge: await api<MemoryRetireChallenge>("/api/memory/forget/challenge", { repo: step.repo, id: step.row.id, reason: text }) });
      }
    });
  const sign = () =>
    run(async () => {
      if (step.kind === "ruling") {
        const assertion = await signWithPasskey(step.challenge.options);
        const done = await api<MemoryRulingResult>("/api/memory/ruling", { ...step.challenge.ruling, assertion });
        onDone(done.text);
      }
      if (step.kind === "retire") {
        const assertion = await signWithPasskey(step.challenge.options);
        const done = await api<CommandResult>("/api/memory/forget", { ...step.challenge.retire, assertion });
        onDone(done.text);
      }
    });
  const typing = step.kind === "retire-reason";
  const title = step.kind === "ruling" ? "Owner ruling" : "Retire owner ruling";
  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          {typing ? (
            <Button onClick={() => void prepare()} disabled={busy || typed.trim() === ""}>
              Next
            </Button>
          ) : (
            <Button onClick={() => void sign()} disabled={busy}>
              Sign with passkey
            </Button>
          )}
        </>
      }
    >
      {step.kind === "retire-reason" && (
        <>
          <p className="memory-fact">“{step.row.text}”</p>
          <TextField label="Why it no longer holds" value={typed} maxLength={1000} onChange={(e) => setTyped(e.target.value)} />
        </>
      )}
      {step.kind === "ruling" && (
        <>
          <p>Your passkey signs exactly this. Every later session on {step.challenge.ruling.repo} reads it as your ruling.</p>
          <p className="memory-fact">“{step.challenge.ruling.text}”</p>
          <p className="muted small">
            <code>{step.challenge.ruling.id}</code> · {step.challenge.ruling.at}
          </p>
        </>
      )}
      {step.kind === "retire" && (
        <>
          <p>Your passkey signs the retirement of {step.challenge.retire.id}, with this reason:</p>
          <p className="memory-fact">“{step.challenge.retire.reason}”</p>
        </>
      )}
      {error !== undefined && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/** The facts in their groups, each in the server's order; a group with no fact does not show. */
function Facts({ rows, disabled, onRetire, onMakeRuling }: { rows: readonly MemoryFactRow[]; disabled: boolean; onRetire: (row: MemoryFactRow) => void; onMakeRuling: (row: MemoryFactRow) => void }) {
  const live = rows.filter((r) => r.retired === undefined);
  const now = new Date();
  // Only `ruling`, which the server sets for a signature that verifies, puts a fact among the owner's.
  const groups = [
    { id: "memory-rulings", name: "Your rulings", facts: live.filter((r) => r.ruling !== undefined) },
    { id: "memory-saved", name: "Saved by sessions", facts: live.filter((r) => r.ruling === undefined) },
    { id: "memory-gone", name: "Retired", facts: rows.filter((r) => r.retired !== undefined) },
  ];
  return groups
    .filter((g) => g.facts.length > 0)
    .map((g) => (
      <section key={g.id}>
        <h2 id={g.id}>{g.name}</h2>
        <ul className="memory-list" aria-labelledby={g.id}>
          {g.facts.map((row) => (
            <li key={row.id} className="memory-item">
              <div className="memory-body">
                <p>{row.text}</p>
                <p className="muted small">{factLine(row, now)}</p>
                {row.rulingProblem !== undefined && <p className="muted small">Not a ruling: its signature does not hold ({row.rulingProblem}). Make ruling signs it again.</p>}
                <Details row={row} />
              </div>
              {row.retired === undefined && (
                <div className="memory-actions">
                  {row.ruling === undefined && (
                    <Button variant="text" aria-label={`Make ruling ${row.id}`} disabled={disabled} onClick={() => onMakeRuling(row)}>
                      Make ruling
                    </Button>
                  )}
                  <Button variant="text" aria-label={`Retire ${row.id}`} disabled={disabled} onClick={() => onRetire(row)}>
                    Retire
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    ));
}

function Details({ row }: { row: MemoryFactRow }) {
  return (
    <details className="memory-details">
      <summary aria-label={`Details of ${row.id}`}>Details</summary>
      <FactList
        facts={[
          { label: "Id", value: <code>{row.id}</code> },
          { label: "Saved", value: `${fullDay(row.savedAt)}, by ${row.savedBy}` },
          { label: "Last seen", value: `${fullDay(row.lastSeenAt)}, by ${row.lastSeenBy}` },
          { label: "Seen", value: times(row.seen) },
          { label: "Recalled", value: row.recalled === undefined ? "never" : `${times(row.recalled.count)}, last on ${fullDay(row.recalled.at)}` },
        ]}
      />
    </details>
  );
}
