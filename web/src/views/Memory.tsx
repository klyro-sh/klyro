import { type FormEvent, useState } from "react";
import type { ActionResult } from "../../../src/web/shared-actions";
import type { MemoryFactRow, MemoryRetireChallenge, MemoryRulingChallenge, MemoryRulingResult, MemoryView } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { Badge, Button, Checkbox, Dialog, EmptyState, ErrorState, LoadingState, Select, Table, type TableColumn, TextField } from "../components";
import { signWithPasskey } from "../passkey";
import { usePoll } from "../usePoll";

/** The address the page reads: the repo, the words and "Show retired" it was asked for. */
export function memoryQuery(repo: string | undefined, words: string, all: boolean): string {
  const params = new URLSearchParams();
  if (repo !== undefined) params.set("repo", repo);
  if (words !== "") params.set("words", words);
  if (all) params.set("all", "1");
  const query = params.toString();
  return query === "" ? "/api/memory" : `/api/memory?${query}`;
}

const day = (at: string) => at.slice(0, 10);

/**
 * The facts sessions saved about each repo with `klyro remember`, filtered as
 * `klyro recall` filters them, with Retire on each live one: the same code as
 * `klyro forget`. Sessions wrote every fact, so each is shown only as text.
 */
export function Memory() {
  const [repo, setRepo] = useState<string>();
  const [typed, setTyped] = useState("");
  const [words, setWords] = useState("");
  const [all, setAll] = useState(false);
  const query = memoryQuery(repo, words, all);
  // No event reports a new fact, so the page reads again on a slow timer, on each change of the filter, and after a retire.
  const polled = usePoll(() => api<MemoryView>(query), 300_000, { on: [], always: true, key: query });
  const data = polled.data;

  // The repo shown stays the one asked for once the owner filters, even when the server picked it.
  const shown = repo ?? data?.repo;
  const filter = (event: FormEvent) => {
    event.preventDefault();
    setRepo(shown);
    setWords(typed.trim());
  };
  // Every change of the filter also takes the words typed so far, so none are dropped unseen.
  const pickRepo = (value: string) => {
    setRepo(value);
    setWords(typed.trim());
  };
  const showRetired = (on: boolean) => {
    setRepo(shown);
    setWords(typed.trim());
    setAll(on);
  };

  return (
    <section className="view">
      <div className="view-head">
        <h1>Memory</h1>
      </div>
      <p className="muted">
        Short facts sessions saved about each repo with <code>klyro remember</code>, so later sessions need not find them again. Retire one that no longer holds: recall stops listing it, and
        it stays in the file as the record. An owner ruling is a fact you signed with your passkey here: sessions rank it above the facts they wrote, and only you retire it.
      </p>
      {polled.error !== undefined && <ErrorState title="Could not load the facts" message={polled.error} onRetry={() => void polled.reload()} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <>
          {data.repos.length > 0 && (
            <form className="memory-filters" onSubmit={filter}>
              <Select
                label="Repo"
                value={data.repo ?? ""}
                options={data.repos.map((r) => ({ value: r.repo, label: "error" in r ? `${r.repo} (cannot be read)` : `${r.repo} (${r.live} live, ${r.retired} retired)` }))}
                onChange={pickRepo}
              />
              <TextField label="Words" value={typed} maxLength={200} onChange={(e) => setTyped(e.target.value)} />
              <Button type="submit" variant="secondary">
                Filter
              </Button>
              <Checkbox label="Show retired" checked={all} onChange={showRetired} />
            </form>
          )}
          {data.repos.map((r) =>
            "error" in r && r.repo !== data.repo ? (
              <p key={r.repo} className="status error memory-note">
                {r.repo}: {r.error}
              </p>
            ) : null,
          )}
          {data.error !== undefined && <ErrorState title="Could not read the memory" message={data.error} />}
          {data.repos.length === 0 && data.error === undefined && <EmptyState title="No facts yet. Sessions save them with klyro remember." />}
          {data.repo !== undefined && data.error === undefined && <Facts repo={data.repo} rows={data.facts} words={words} reload={() => void polled.reload()} />}
        </>
      )}
    </section>
  );
}

/** One signing step the dialog walks through: what the owner types, then the exact content the passkey signs. */
type Signing =
  | { readonly kind: "add" }
  | { readonly kind: "ruling"; readonly challenge: MemoryRulingChallenge }
  | { readonly kind: "retire-reason"; readonly row: MemoryFactRow }
  | { readonly kind: "retire"; readonly challenge: MemoryRetireChallenge };

/**
 * Owner rulings: Add owner ruling and Make ruling ask the server for the exact
 * content first, show it, and only then open the passkey prompt; Retire on a
 * ruling does the same for its reason. The server checks the signature.
 */
function RulingDialog({ repo, signing, onClose, onDone }: { repo: string; signing: Signing; onClose: () => void; onDone: (text: string) => void }) {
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
      if (step.kind === "add") setStep({ kind: "ruling", challenge: await api<MemoryRulingChallenge>("/api/memory/ruling/challenge", { repo, text }) });
      if (step.kind === "retire-reason") {
        setStep({ kind: "retire", challenge: await api<MemoryRetireChallenge>("/api/memory/forget/challenge", { repo, id: step.row.id, reason: text }) });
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
        const done = await api<ActionResult>("/api/memory/forget", { ...step.challenge.retire, assertion });
        onDone(done.text);
      }
    });
  const typing = step.kind === "add" || step.kind === "retire-reason";
  const title = step.kind === "add" || step.kind === "ruling" ? "Owner ruling" : "Retire owner ruling";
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
      {step.kind === "add" && <TextField label="The ruling, in one short line" value={typed} maxLength={1000} onChange={(e) => setTyped(e.target.value)} />}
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

function Facts({ repo, rows, words, reload }: { repo: string; rows: readonly MemoryFactRow[]; words: string; reload: () => void }) {
  const { ask } = useActions();
  const [signing, setSigning] = useState<Signing>();
  const [done, setDone] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const retire = (row: MemoryFactRow) => {
    if (row.ruling !== undefined) {
      setSigning({ kind: "retire-reason", row });
      return;
    }
    ask({
      title: `Retire ${row.id}`,
      text: `“${row.text}”`,
      fields: [{ name: "reason", label: "Why it no longer holds", type: "textarea" }],
      build: (v) => {
        const reason = typeof v.reason === "string" ? v.reason.trim() : "";
        return reason !== "" ? { kind: "memory-forget", repo, id: row.id, reason } : undefined;
      },
      runLabel: "Retire",
    });
  };
  // Make ruling asks for the content of this fact at once: there is nothing to type.
  const makeRuling = async (row: MemoryFactRow) => {
    setFailed(undefined);
    try {
      setSigning({ kind: "ruling", challenge: await api<MemoryRulingChallenge>("/api/memory/ruling/challenge", { repo, text: row.text }) });
    } catch (e) {
      setFailed((e as Error).message);
    }
  };
  const columns: readonly TableColumn<MemoryFactRow>[] = [
    {
      key: "fact",
      header: "Fact",
      render: (row) => (
        <>
          <div className="memory-fact">
            {row.ruling !== undefined && (
              <>
                <Badge tone="accent">Ruling</Badge>{" "}
              </>
            )}
            {row.text}
          </div>
          <div className="muted small">
            <code>{row.id}</code>
            {row.ruling !== undefined && ` · signed by you ${day(row.ruling.at)}`}
            {row.recalled !== undefined && ` · recalled ${row.recalled.count === 1 ? "once" : `${row.recalled.count} times`}, last ${day(row.recalled.at)}`}
          </div>
          {row.rulingProblem !== undefined && <div className="muted small">Not a ruling: its signature does not hold ({row.rulingProblem}). Make ruling signs it again.</div>}
          {row.retired !== undefined && (
            <div className="small">
              <Badge tone="warn">Retired</Badge> {day(row.retired.at)} by {row.retired.by}: {row.retired.reason}
            </div>
          )}
        </>
      ),
    },
    {
      key: "saved",
      header: "Saved",
      render: (row) => (
        <>
          {day(row.savedAt)}
          <div className="muted small">{row.savedBy}</div>
        </>
      ),
    },
    {
      key: "last",
      header: "Last seen",
      render: (row) => (
        <>
          {day(row.lastSeenAt)}
          <div className="muted small">{row.lastSeenBy}</div>
        </>
      ),
    },
    { key: "seen", header: "Seen", align: "end", render: (row) => String(row.seen) },
    {
      key: "retire",
      header: "Actions",
      render: (row) =>
        row.retired === undefined ? (
          <>
            {row.ruling === undefined && (
              <Button variant="secondary" size="sm" aria-label={`Make ${row.id} a ruling`} onClick={() => void makeRuling(row)}>
                Make ruling
              </Button>
            )}{" "}
            <Button variant="secondary" size="sm" aria-label={`Retire ${row.id}`} onClick={() => retire(row)}>
              Retire
            </Button>
          </>
        ) : null,
    },
  ];
  const empty = words === "" ? `No facts for ${repo}.` : `No facts for ${repo} match: ${words}.`;
  return (
    <>
      <div className="view-head">
        <Button variant="secondary" onClick={() => setSigning({ kind: "add" })}>
          Add owner ruling
        </Button>
      </div>
      <p className={failed !== undefined ? "status error" : "status"} role="status" aria-live="polite">
        {failed ?? done ?? ""}
      </p>
      <Table caption="Facts" columns={columns} rows={rows} rowKey={(row) => row.id} empty={<EmptyState title={empty} />} />
      {signing !== undefined && (
        <RulingDialog
          repo={repo}
          signing={signing}
          onClose={() => setSigning(undefined)}
          onDone={(text) => {
            setSigning(undefined);
            setFailed(undefined);
            setDone(text);
            reload();
          }}
        />
      )}
    </>
  );
}
