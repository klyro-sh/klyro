import { type FormEvent, useState } from "react";
import type { MemoryFactRow, MemoryView } from "../../../src/web/shared-admin";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { Badge, Button, Checkbox, EmptyState, ErrorState, LoadingState, Select, Table, type TableColumn, TextField } from "../components";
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
        it stays in the file as the record.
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
          {data.repo !== undefined && data.error === undefined && <Facts repo={data.repo} rows={data.facts} words={words} />}
        </>
      )}
    </section>
  );
}

function Facts({ repo, rows, words }: { repo: string; rows: readonly MemoryFactRow[]; words: string }) {
  const { ask } = useActions();
  const retire = (row: MemoryFactRow) =>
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
  const columns: readonly TableColumn<MemoryFactRow>[] = [
    {
      key: "fact",
      header: "Fact",
      render: (row) => (
        <>
          <div className="memory-fact">{row.text}</div>
          <div className="muted small">
            <code>{row.id}</code>
            {row.recalled !== undefined && ` · recalled ${row.recalled.count === 1 ? "once" : `${row.recalled.count} times`}, last ${day(row.recalled.at)}`}
          </div>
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
      header: "Retire",
      render: (row) =>
        row.retired === undefined ? (
          <Button variant="secondary" size="sm" aria-label={`Retire ${row.id}`} onClick={() => retire(row)}>
            Retire
          </Button>
        ) : null,
    },
  ];
  const empty = words === "" ? `No facts for ${repo}.` : `No facts for ${repo} match: ${words}.`;
  return <Table caption="Facts" columns={columns} rows={rows} rowKey={(row) => row.id} empty={<EmptyState title={empty} />} />;
}
