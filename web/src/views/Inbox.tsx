import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { DecisionsResponse, DecisionViewJson } from "../../../src/web/shared";
import { ago, api, read } from "../api";
import { Button, ErrorState, ListDetail, ListRow, LoadingState, TextField, useChosen } from "../components";
import { groupOf, kindOf } from "../decision-groups";
import { useIdentity } from "../identity";
import { useNarrow } from "../narrow";
import { registerPasskey, signWithPasskey } from "../passkey";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { DecisionDetail, type Status } from "./inbox/DecisionDetail";
import { type Auto, autoAfter, shownView } from "./inbox/open-decision";
import { PasskeyNotice } from "./PasskeyNotice";
import "./inbox.css";

/** A batch answer that failed, kept until the list reloaded after it shows what was written. */
interface FailedBatch {
  readonly ids: readonly string[];
  readonly chosen: string;
  readonly message: string;
}

/** "1 decision", "2 decisions". */
function decisions(n: number): string {
  return `${n} decision${n === 1 ? "" : "s"}`;
}

function headingOf(open: number | undefined): string {
  if (open === undefined) return "Inbox";
  if (open === 0) return "No decision waits for you";
  return open === 1 ? "One decision waits for you" : `${open} decisions wait for you`;
}

const idOf = (view: DecisionViewJson) => view.decision.posted.id;
const find = (list: DecisionsResponse | undefined, id: string | undefined) => list?.decisions.find((v) => idOf(v) === id);

/**
 * Whether a decision can join one signed answer: an open trust decision this page
 * can sign. Over Tailscale with no passkey registered for the page, none can.
 */
function selectable(view: DecisionViewJson, list: DecisionsResponse): boolean {
  const localhostOnly = list.remote === true && !list.passkey && view.needsSignature;
  return view.decision.posted.askFirst === "trust-folder" && groupOf(view) === "open" && !localhostOnly;
}

/** The map without `key`; the same map when it has none. */
function without<V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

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

/**
 * The two reads and the open decision. The first read holds every open and answered decision; the second, of the
 * newest 100 of all, only gives the past ones and an open decision that the first does not have.
 */
function useDecisions(past: boolean) {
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
  // The server sends the newest first.
  const open = (data?.decisions ?? []).filter((v) => groupOf(v) === "open").reverse();

  const chosen = useChosen("id");
  const narrow = useNarrow();
  const [storedAuto, setAuto] = useState<Auto>(undefined);
  const auto = autoAfter(storedAuto, { named: chosen.id !== undefined, loaded: data !== undefined, narrow, oldest: open[0] && idOf(open[0]) });
  // Set while rendering, so that no frame shows the old one.
  if (auto !== storedAuto) setAuto(auto);
  const id = chosen.id ?? auto ?? undefined;

  const listed = find(data, id);
  const missing = data !== undefined && listed === undefined ? id : undefined;
  // `asked` is the decision an answer was read for: an older answer says nothing about it.
  const second = usePoll(async () => ({ asked: missing, list: await read<DecisionsResponse>("/api/decisions?all=1") }), 15_000, {
    on: ["decision"],
    off: !past && missing === undefined,
    key: missing ?? "",
  });
  const older = find(second.data?.list, id);
  const answered = missing !== undefined && second.data?.asked === missing;
  const [last, setLast] = useState<DecisionViewJson>();
  const view = shownView({ id, listed, older, answered, last });
  if (view !== undefined && view !== last) setLast(view);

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
    open,
    /** The past decisions the second read has and the first does not list. */
    pastOnes: (second.data?.list.decisions ?? []).filter((v) => groupOf(v) === "past" && find(data, idOf(v)) === undefined),
    /** The second read's error, while the page needs that read. */
    olderError: past || missing !== undefined ? second.error : undefined,
    reloadOlder: second.reload,
    view,
    /** The view comes from the first read, so it can be answered. */
    current: view !== undefined && view === listed,
    /** Neither read has the decision. */
    unknown: answered && view === undefined,
    choose(next: string) {
      if (next === chosen.id) return;
      setAuto(null);
      chosen.choose(next);
    },
    close() {
      setAuto(null);
      if (chosen.id !== undefined) chosen.close();
    },
  };
}

export function Inbox() {
  const signIn = useIdentity().view?.signIn === true;
  const { nameOf } = useTrackNames();
  const [past, setPast] = useState(false);
  const { first, data, accept, open, pastOnes, olderError, reloadOlder, view, current, unknown, choose, close } = useDecisions(past);
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  // Trust decisions picked for one signed answer: each id with the digest the page showed when it was selected.
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(new Map());
  const [failed, setFailed] = useState<FailedBatch>();
  // By a decision's id: the note the owner typed and did not send yet, and what became of the last answer.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [statuses, setStatuses] = useState<ReadonlyMap<string, Status>>(new Map());
  // The double-submit guard: set before the first await, so a second click before React re-renders finds it.
  const inFlight = useRef(false);
  // The decision "Next question" opens, whose question takes the focus as it shows.
  const arriving = useRef<string>(undefined);
  const openId = view === undefined ? undefined : idOf(view);
  const shownId = useRef(openId);
  useEffect(() => {
    shownId.current = openId;
  });

  // A decision that is no longer selectable, or whose question changed after it was selected, leaves the selection.
  useEffect(() => {
    if (data === undefined) return;
    const byId = new Map(data.decisions.map((v) => [idOf(v), v]));
    setSelected((prev) => {
      const next = new Map(
        [...prev].filter(([id, digest]) => {
          const view = byId.get(id);
          return view !== undefined && selectable(view, data) && view.decision.digest === digest;
        }),
      );
      return next.size === prev.size ? prev : next;
    });
  }, [data]);

  // Says what a failed batch left answered, from the list reloaded after it (or the old list when that reload failed).
  useEffect(() => {
    if (failed === undefined) return;
    setFailed(undefined);
    const byId = new Map((data?.decisions ?? []).map((v) => [idOf(v), v]));
    const stillSelectable = (id: string) => {
      const view = byId.get(id);
      return view !== undefined && data !== undefined && selectable(view, data);
    };
    const k = failed.ids.filter((id) => byId.get(id)?.decision.answer?.chosen === failed.chosen && !stillSelectable(id)).length;
    const n = failed.ids.length;
    // An id neither answered nor selectable any more (withdrawn, gone, answered otherwise) is dropped uncounted.
    setSelected((prev) => {
      const next = new Map([...prev].filter(([id]) => k !== n && (!failed.ids.includes(id) || stillSelectable(id))));
      return next.size === prev.size ? prev : next;
    });
    if (k === 0) setStatus({ text: `Not answered: ${failed.message}`, error: true });
    else if (k < n) setStatus({ text: `Answered ${k} of ${n} decisions before an error: ${failed.message}. The rest stay selected.`, error: true });
    else setStatus({ text: `Answered ${decisions(n)}, then an error: ${failed.message}.`, error: true });
  }, [data, failed]);

  const select = (view: DecisionViewJson, checked: boolean) =>
    setSelected((prev) => (checked ? new Map(prev).set(idOf(view), view.decision.digest) : without(prev, idOf(view))));

  /**
   * Answers every selected trust decision with one passkey signature. The body
   * holds only ids, the digests the owner saw and the option: the server reads
   * each decision from its own file and rebuilds the list it signs.
   */
  const answerBatch = async (chosen: string) => {
    if (inFlight.current || selected.size === 0) return;
    inFlight.current = true;
    setBusy(true);
    // Built once: a change to the selection during the request does not touch what is signed and sent.
    const entries = [...selected].map(([id, digest]) => ({ id, digest })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    setStatus({ text: `Waiting for your passkey to answer ${decisions(entries.length)}…`, error: false });
    try {
      const options = await api("/api/decision-batch/challenge", { entries, chosen });
      const assertion = await signWithPasskey(options);
      const result = await api<{ decisions: readonly DecisionViewJson[]; told: boolean }>("/api/decision-batch/answer", { entries, chosen, assertion });
      const n = result.decisions.length;
      setStatus({
        text: result.told ? `Answered ${decisions(n)}.` : `Answered ${decisions(n)}; the track's manager could not be told and finds the answers when it next looks.`,
        error: false,
      });
      setSelected(new Map());
      await first.reload();
    } catch (e) {
      const message = (e as Error).message;
      // reload catches its own errors, so the batch is settled on the reloaded list, or the old one when the reload failed.
      await first.reload();
      setFailed({ ids: entries.map((entry) => entry.id), chosen, message });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const register = async () => {
    try {
      // Over Tailscale a passkey is registered with a one-time code from the local Settings page.
      await registerPasskey(data?.remote === true ? { code } : {});
      setStatus({ text: "Passkey registered.", error: false });
      await first.reload();
    } catch (e) {
      setStatus({ text: `The passkey was not registered: ${(e as Error).message}`, error: true });
    }
  };

  /** Sends one answer, with the digest of the question the owner saw. True once it is accepted, false when refused, undefined when another answer is on its way. */
  const answer = async (view: DecisionViewJson, chosen: string, note: string): Promise<boolean | undefined> => {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    setBusy(true);
    setStatus(undefined);
    const id = idOf(view);
    setStatuses((prev) => without(prev, id));
    const say = (said: Status) => setStatuses((prev) => new Map(prev).set(id, said));
    try {
      let assertion: unknown;
      if (view.needsSignature) {
        const options = await api(`/api/decisions/${encodeURIComponent(id)}/challenge`, { chosen, note });
        assertion = await signWithPasskey(options);
      }
      const result = await api<{ told: boolean }>(`/api/decisions/${encodeURIComponent(id)}/answer`, {
        chosen,
        note,
        digest: view.decision.digest,
        ...(assertion !== undefined ? { assertion } : {}),
      });
      say({ text: result.told ? `Answered ${id}.` : `Answered ${id}; the track's manager could not be told and finds the answer when it next looks.`, error: false });
      accept(id, chosen, note);
      setDrafts((prev) => without(prev, id));
      return true;
    } catch (e) {
      const message = (e as Error).message;
      say({ text: `Not answered: ${message}`, error: true });
      // Its own line is not on the screen, so the page's line says it.
      if (shownId.current !== id) setStatus({ text: `Not answered: ${view.decision.posted.question}: ${message}`, error: true });
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const show = (id: string) => {
    arriving.current = undefined;
    choose(id);
  };
  const next = open.find((v) => idOf(v) !== openId && !selected.has(idOf(v)));
  const row = (v: DecisionViewJson) => {
    const id = idOf(v);
    const age = ago(v.decision.postedAt);
    return (
      <li key={id}>
        <ListRow
          title={v.decision.posted.question}
          meta={`${kindOf(v)}, ${nameOf(v.decision.posted.track)}`}
          status={selected.has(id) ? `Selected, ${age}` : age}
          chosen={id === openId}
          onClick={() => show(id)}
        />
      </li>
    );
  };
  const groups = [
    { title: undefined, views: open },
    { title: "Answered, not acted on yet", views: (data?.decisions ?? []).filter((v) => groupOf(v) === "answered") },
    { title: "Past answers", views: past ? pastOnes : [] },
  ].filter((group) => group.views.length > 0);

  return (
    <section className={view === undefined ? "view inbox" : "view inbox inbox-open"}>
      <div className="view-head">
        <h1>{headingOf(data === undefined ? undefined : open.length)}</h1>
        <Button variant="text" aria-pressed={past} onClick={() => setPast(!past)}>
          Past answers
        </Button>
      </div>
      {data !== undefined &&
        !data.passkey &&
        data.remote !== true &&
        (signIn ? (
          <PasskeyNotice linkToAccess />
        ) : (
          <div className="notice">
            No passkey yet. Answers to risky decisions need one.{" "}
            <Button onClick={() => void register()}>Register a passkey</Button>
          </div>
        ))}
      {data !== undefined && !data.passkey && data.remote === true && (
        <div className="notice inbox-enroll">
          <p>To sign answers from this device, generate a code on Klyro's local Settings page and enter it here.</p>
          <TextField label="Enrollment code" placeholder="ABCDE-FGHJK" value={code} onChange={(e) => setCode(e.target.value)} />
          <Button disabled={code.trim() === ""} onClick={() => void register()}>
            Register a passkey
          </Button>
        </div>
      )}
      {first.error !== undefined && <ErrorState title="Could not load decisions" message={first.error} onRetry={first.reload} />}
      {olderError !== undefined && <ErrorState title="Could not load past decisions" message={olderError} onRetry={reloadOlder} />}
      <StatusLine status={status} />
      {data !== undefined && data.decisions.some((v) => selectable(v, data)) && (
        <div role="group" aria-label="Answer selected trust decisions" className="notice inbox-batch">
          <span aria-live="polite">{selected.size} selected</span>
          <Button disabled={busy || selected.size === 0} onClick={() => void answerBatch("trust")}>
            Trust selected
          </Button>
          <Button variant="secondary" disabled={busy || selected.size === 0} onClick={() => void answerBatch("dont-trust")}>
            Don't trust selected
          </Button>
        </div>
      )}
      {unknown && <p className="muted">That decision is not among the last 100.</p>}
      {data === undefined && first.error === undefined && <LoadingState />}
      {data !== undefined && (
        <ListDetail
          shape="detail"
          listLabel="Questions"
          detailLabel="Chosen question"
          list={groups.map((group) => (
            <Group key={group.title ?? "open"} title={group.title}>
              {group.views.map(row)}
            </Group>
          ))}
          empty={groups.length > 0 && <p className="muted">Choose a question to see it here.</p>}
          detail={
            view !== undefined && (
              <DecisionDetail
                key={openId}
                view={view}
                current={current}
                busy={busy}
                remote={data.remote === true}
                passkey={data.passkey}
                status={statuses.get(idOf(view))}
                draft={drafts.get(idOf(view))}
                onDraft={(note) => setDrafts((prev) => new Map(prev).set(idOf(view), note))}
                select={current && selectable(view, data) ? { selected: selected.has(idOf(view)), onSelect: (checked) => select(view, checked) } : undefined}
                onAnswer={(chosen, note) => answer(view, chosen, note)}
                onNext={
                  next &&
                  (() => {
                    show(idOf(next));
                    arriving.current = idOf(next);
                  })
                }
                arriving={arriving}
              />
            )
          }
          onClose={close}
        />
      )}
    </section>
  );
}

function StatusLine({ status }: { status: Status | undefined }) {
  return (
    <p className={status?.error ? "status error" : "status"} role="status" aria-live="polite">
      {status?.text ?? ""}
    </p>
  );
}

function Group({ title, children }: { title: string | undefined; children: ReactNode }) {
  return (
    <>
      {title !== undefined && <h2>{title}</h2>}
      <ul className="inbox-list">{children}</ul>
    </>
  );
}
