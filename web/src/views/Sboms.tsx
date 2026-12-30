import { useCallback, useEffect, useId, useRef, useState } from "react";
import { SBOM_FORMATS, type SbomFormat, type SbomLockfileRow, type SbomRepoRow, type SbomsView } from "../../../src/web/shared-admin";
import { api } from "../api";
import { timeOf } from "../by-day";
import { Button, EmptyState, ErrorState, LoadingState } from "../components";
import { fullDay } from "../day";
import { visibleLine } from "../visible-text";
import "./sboms.css";

const PATH = "/api/admin/sboms";
const FORMATS: Readonly<Record<SbomFormat, { readonly name: string; readonly ending: string }>> = {
  cyclonedx: { name: "CycloneDX", ending: ".cdx.json" },
  spdx: { name: "SPDX", ending: ".spdx.json" },
};
const REASONS_SHOWN = 3;
const LEFT_OUT_SHOWN = 10;
const MAX_FILE_NAME = 120;
/** How long the saved document's address stays: a browser may ask the owner first. */
const ADDRESS_MS = 60_000;

type Made = Extract<SbomRepoRow, { state: "made" }>;

interface State {
  readonly repos: readonly SbomRepoRow[] | undefined;
  /** Counts the answers, so that a new list starts without the failures of the one before. */
  readonly answer: number;
  readonly busy: boolean;
  readonly error: string | undefined;
}

/** The list, read as the tab opens and on Reload. Never on a timer, so not `usePoll`: an SBOM changes at most once an hour. */
function useSboms(): State & { readonly reload: () => void } {
  const [state, setState] = useState<State>({ repos: undefined, answer: 0, busy: true, error: undefined });
  // Only the newest request sets what shows, and none does once the tab is gone.
  const newest = useRef(0);
  const reload = useCallback(async () => {
    const request = ++newest.current;
    setState((now) => ({ ...now, busy: true, error: undefined }));
    try {
      const { repos } = await api<SbomsView>(PATH);
      if (request === newest.current) setState((now) => ({ repos, answer: now.answer + 1, busy: false, error: undefined }));
    } catch (e) {
      if (request === newest.current) setState((now) => ({ ...now, busy: false, error: (e as Error).message }));
    }
  }, []);
  useEffect(() => {
    void reload();
    return () => void newest.current++;
  }, [reload]);
  return { ...state, reload: () => void reload() };
}

/** The newest SBOM of each repo's default branch, to download. Branches, paths and reasons are other people's text, so each is shown with nothing hidden. */
export function Sboms() {
  const { repos, answer, busy, error, reload } = useSboms();
  return (
    <section className="view">
      <div className="view-head">
        <h2>SBOMs</h2>
        <Button variant="secondary" busy={busy} onClick={reload}>
          Reload
        </Button>
      </div>
      <p className="muted sboms-intro">An SBOM lists the packages a repo uses, with their versions and licences. Klyro makes a new one within the hour when a lockfile changes on a repo's default branch.</p>
      {error !== undefined && <ErrorState title="Could not load the SBOMs" message={error} />}
      {repos === undefined && busy && <LoadingState />}
      {repos?.length === 0 && (
        <EmptyState title="No SBOM yet.">
          Klyro makes one once a pull request changes a JavaScript or Python lockfile and <code>cve-lite</code> is installed.
        </EmptyState>
      )}
      {repos?.map((row) => <Repo key={`${answer} ${row.repo}`} row={row} />)}
    </section>
  );
}

function Repo({ row }: { row: SbomRepoRow }) {
  const heading = useId();
  return (
    <section className="sboms-repo" aria-labelledby={heading}>
      <h3 id={heading}>{visibleLine(row.repo)}</h3>
      {row.state === "none" && <p className="muted">No SBOM yet. Klyro looks again every hour.</p>}
      {row.state === "unread" && <p>Its SBOM could not be read.</p>}
      {row.state === "made" && <Sbom sbom={row} />}
    </section>
  );
}

/** The first `shown` texts, then the number of the rest. */
function listed(texts: readonly string[], shown: number, more = 0): string {
  const rest = Math.max(0, texts.length - shown) + more;
  return `${texts.slice(0, shown).map(visibleLine).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

function Sbom({ sbom }: { sbom: Made }) {
  const { branch, commit, at, lockfiles, leftOut, leftOutMore = 0 } = sbom;
  return (
    <>
      <p className="muted">
        {visibleLine(branch)} at <code>{commit.slice(0, 7)}</code>, made{" "}
        <time dateTime={at}>
          {fullDay(at)}, {timeOf(at)}
        </time>
      </p>
      <ul className="sboms-lockfiles">
        {lockfiles.map((lockfile, place) => (
          // A record never changes its order, and two lockfiles can have one name.
          <Lockfile key={place} sbom={sbom} lockfile={lockfile} place={place} />
        ))}
      </ul>
      {leftOut.length + leftOutMore > 0 && <p className="sboms-left-out">Partial: these lockfiles are not in it: {listed(leftOut, LEFT_OUT_SHOWN, leftOutMore)}</p>}
    </>
  );
}

function Lockfile({ sbom, lockfile, place }: { sbom: Made; lockfile: SbomLockfileRow; place: number }) {
  const [loading, setLoading] = useState<SbomFormat>();
  const [error, setError] = useState<string>();
  // Set at once: a second press can come before the button is drawn as busy.
  const busy = useRef(false);
  const download = async (format: SbomFormat) => {
    if (busy.current) return;
    busy.current = true;
    setLoading(format);
    setError(undefined);
    try {
      const query = new URLSearchParams({ repo: sbom.repo, commit: sbom.commit, lockfile: String(place), format });
      save(await api<unknown>(`${PATH}/document?${query}`), sbomFileName(sbom, lockfile.file, format));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busy.current = false;
      setLoading(undefined);
    }
  };
  const file = visibleLine(lockfile.file);
  return (
    <li>
      <div className="sboms-lockfile">
        <p>
          <code>{file}</code> <span className="muted">{"problem" in lockfile ? visibleLine(lockfile.problem) : `${lockfile.packages} package${lockfile.packages === 1 ? "" : "s"}`}</span>
        </p>
        {"packages" in lockfile && (
          <div className="sboms-downloads">
            {SBOM_FORMATS.map((format) => {
              const words = loading === format ? `Loading ${FORMATS[format].name}` : FORMATS[format].name;
              return (
                <Button key={format} variant="secondary" busy={loading === format} disabled={loading !== undefined} aria-label={`${words} of ${file} in ${visibleLine(sbom.repo)}`} onClick={() => void download(format)}>
                  {words}
                </Button>
              );
            })}
          </div>
        )}
      </div>
      {"packages" in lockfile && lockfile.incomplete !== undefined && (
        <p className="sboms-incomplete">{lockfile.incomplete.length === 0 ? "May be incomplete." : `May be incomplete: ${listed(lockfile.incomplete, REASONS_SHOWN)}`}</p>
      )}
      {error !== undefined && (
        <p className="sboms-failed" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

/** A name that no folder, hidden file or hidden ending can come from: only plain characters, and no dot at its start. */
export function sbomFileName({ repo, commit }: Pick<Made, "repo" | "commit">, lockfile: string, format: SbomFormat): string {
  const name = `${repo}-${commit.slice(0, 7)}-${lockfile}`.replace(/[^A-Za-z0-9._-]/gu, "-").replace(/^\.+/, "");
  return `${name.slice(0, MAX_FILE_NAME)}${FORMATS[format].ending}`;
}

/** Saves a document as a file: a plain link to the API cannot, since each call needs a header. */
function save(content: unknown, name: string): void {
  const address = URL.createObjectURL(new Blob([`${JSON.stringify(content, null, 2)}\n`], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = address;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(address), ADDRESS_MS);
}
