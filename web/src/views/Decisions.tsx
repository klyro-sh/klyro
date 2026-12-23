import { Fragment, useEffect, useId, useRef, useState } from "react";
import type { DecisionsResponse, DecisionViewJson } from "../../../src/web/shared";
import { useActions } from "../action-dialog";
import { api } from "../api";
import { Badge, Button, Checkbox, EmptyState, ErrorState, LoadingState, TextField } from "../components";
import { useIdentity } from "../identity";
import { registerPasskey, signWithPasskey } from "../passkey";
import { RelatedBar } from "../related";
import { usePoll } from "../usePoll";
import { PasskeyNotice } from "./PasskeyNotice";
import "./decisions.css";

interface Status {
  readonly text: string;
  readonly error: boolean;
}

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

export function Decisions() {
  const signIn = useIdentity().view?.signIn === true;
  const [all, setAll] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const polled = usePoll(() => api<DecisionsResponse>(`/api/decisions${all ? "?all=1" : ""}`), 15_000, { key: String(all), on: ["decision"] });
  // Trust decisions picked for one signed answer: each id with the digest its card showed when it was checked.
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(new Map());
  const [failed, setFailed] = useState<FailedBatch>();
  // The double-submit guard: set before the first await, so a second click before React re-renders finds it.
  const inFlight = useRef(false);
  // The decision a link names (/decisions?id=<id>, a Related bar's decision entry), read once when the page loads.
  const [target] = useState(() => new URLSearchParams(location.search).get("id") ?? undefined);
  const scrolled = useRef(false);

  // Scrolls to that decision's card the first time the list shows it; a later poll or "Show past decisions" does not scroll again once it has.
  useEffect(() => {
    if (target === undefined || scrolled.current) return;
    const card = [...document.querySelectorAll<HTMLElement>("article[data-decision]")].find((el) => el.dataset.decision === target);
    if (card === undefined) return;
    scrolled.current = true;
    card.scrollIntoView({ block: "start" });
  }, [polled.data, target]);

  // A card that is no longer selectable, or whose question changed after it was checked, leaves the selection.
  useEffect(() => {
    const list = polled.data;
    if (list === undefined) return;
    const byId = new Map(list.decisions.map((v) => [v.decision.posted.id, v]));
    setSelected((prev) => {
      const next = new Map(
        [...prev].filter(([id, digest]) => {
          const view = byId.get(id);
          return view !== undefined && selectable(view, list) && view.decision.digest === digest;
        }),
      );
      return next.size === prev.size ? prev : next;
    });
  }, [polled.data]);

  // Says what a failed batch left answered, from the list reloaded after it (or the old list when that reload failed).
  useEffect(() => {
    if (failed === undefined) return;
    setFailed(undefined);
    const list = polled.data;
    const byId = new Map((list?.decisions ?? []).map((v) => [v.decision.posted.id, v]));
    const stillSelectable = (id: string) => {
      const view = byId.get(id);
      return view !== undefined && list !== undefined && selectable(view, list);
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
  }, [polled.data, failed]);

  const select = (view: DecisionViewJson, checked: boolean) =>
    setSelected((prev) => {
      const next = new Map(prev);
      if (checked) next.set(view.decision.posted.id, view.decision.digest);
      else next.delete(view.decision.posted.id);
      return next;
    });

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
      await polled.reload();
    } catch (e) {
      const message = (e as Error).message;
      // reload catches its own errors, so the batch is settled on the reloaded list, or the old one when the reload failed.
      await polled.reload();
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
      await polled.reload();
    } catch (e) {
      setStatus({ text: `The passkey was not registered: ${(e as Error).message}`, error: true });
    }
  };

  const answer = async (view: DecisionViewJson, chosen: string, note: string) => {
    if (busy) return;
    setBusy(true);
    const id = view.decision.posted.id;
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
      setStatus({
        text: result.told ? `Answered ${id}.` : `Answered ${id}; the track's manager could not be told and finds the answer when it next looks.`,
        error: false,
      });
      await polled.reload();
    } catch (e) {
      setStatus({ text: `Not answered: ${(e as Error).message}`, error: true });
    } finally {
      setBusy(false);
    }
  };

  const data = polled.data;
  const views = data?.decisions ?? [];
  const anySelectable = data !== undefined && views.some((v) => selectable(v, data));
  const groups = [
    { title: undefined, views: views.filter((v) => groupOf(v) === "open") },
    { title: "Answered, not acted on yet", views: views.filter((v) => groupOf(v) === "answered") },
    { title: "Past decisions", views: views.filter((v) => groupOf(v) === "past") },
  ];
  return (
    <section className="view">
      <div className="view-head">
        <h1>Decisions</h1>
        <Checkbox label="Show past decisions" checked={all} onChange={(checked) => setAll(checked)} />
      </div>
      <p className={status?.error ? "status error" : "status"} role="status" aria-live="polite">
        {status?.text ?? ""}
      </p>
      {data !== undefined && !data.passkey && data.remote !== true && signIn && <PasskeyNotice linkToAccess />}
      {data !== undefined && !data.passkey && data.remote !== true && !signIn && (
        <div className="notice">
          No passkey yet. Answers to risky decisions need one.{" "}
          <Button onClick={() => void register()}>Register a passkey</Button>
        </div>
      )}
      {data !== undefined && !data.passkey && data.remote === true && (
        <div className="notice decision-enroll">
          <p>To sign answers from this device, generate a code on Klyro's local Settings page and enter it here.</p>
          <TextField label="Enrollment code" placeholder="ABCDE-FGHJK" value={code} onChange={(e) => setCode(e.target.value)} />
          <Button disabled={code.trim() === ""} onClick={() => void register()}>
            Register a passkey
          </Button>
        </div>
      )}
      {anySelectable && (
        <div role="group" aria-label="Answer selected trust decisions" className="notice">
          <span aria-live="polite">{selected.size} selected</span>{" "}
          <Button disabled={busy || selected.size === 0} onClick={() => void answerBatch("trust")}>
            Trust selected
          </Button>{" "}
          <Button variant="secondary" disabled={busy || selected.size === 0} onClick={() => void answerBatch("dont-trust")}>
            Don't trust selected
          </Button>
        </div>
      )}
      {polled.error !== undefined && <ErrorState title="Could not load decisions" message={polled.error} onRetry={polled.reload} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && groups[0]?.views.length === 0 && <EmptyState title="Nothing waits for you." />}
      {data !== undefined &&
        groups.map(
          (group) =>
            group.views.length > 0 && (
              <Fragment key={group.title ?? "open"}>
                {group.title !== undefined && <h2>{group.title}</h2>}
                {group.views.map((view) => (
                  <DecisionCard
                    key={view.decision.posted.id}
                    view={view}
                    busy={busy}
                    remote={data.remote === true}
                    passkey={data.passkey}
                    selectable={selectable(view, data)}
                    selected={selected.has(view.decision.posted.id)}
                    target={view.decision.posted.id === target}
                    onSelect={(checked) => select(view, checked)}
                    onAnswer={(chosen, note) => void answer(view, chosen, note)}
                  />
                ))}
              </Fragment>
            ),
        )}
    </section>
  );
}

/**
 * Where a decision is listed. An answer that still needs its signature leaves
 * the decision open: nobody may act on it until the owner signs.
 */
function groupOf(view: DecisionViewJson): "open" | "answered" | "past" {
  const d = view.decision;
  if (d.status === "withdrawn" || d.acted !== undefined) return "past";
  return view.settled ? "answered" : "open";
}

/**
 * Whether a card can join one signed answer: an open trust decision this page
 * can sign. Over Tailscale with no passkey registered for the page, none can.
 */
function selectable(view: DecisionViewJson, list: DecisionsResponse): boolean {
  const localhostOnly = list.remote === true && !list.passkey && view.needsSignature;
  return view.decision.posted.askFirst === "trust-folder" && groupOf(view) === "open" && !localhostOnly;
}

/** An answered decision: what was chosen and who acts on it next. */
function AnsweredCard({ view, target, onExpand }: { view: DecisionViewJson; target: boolean; onExpand: () => void }) {
  const d = view.decision;
  const p = d.posted;
  const label = p.options.find((o) => o.id === d.answer?.chosen)?.label ?? d.answer?.chosen;
  return (
    <article className={`decision-card decision-card-done${target ? " decision-card-target" : ""}`} aria-label={p.question} aria-current={target ? "true" : undefined} data-decision={p.id}>
      <h2>{p.question}</h2>
      <p>
        You answered: <strong>{label}</strong>{" "}
        {view.signature.state === "signed" && <Badge tone="good">signed</Badge>}
      </p>
      {d.answer?.note && <p className="decision-meta">Note: {d.answer.note}</p>}
      <p className="decision-meta">
        {p.session === "clerk" ? "The clerk acts on it now, or on its next run, within about 10 minutes." : `${p.session} acts on it when it next looks.`}
      </p>
      <RelatedBar links={view.related} label={`Related to ${p.id}`} className="decision-related" />
      <Button variant="secondary" size="sm" onClick={onExpand}>
        Show details or change answer
      </Button>
    </article>
  );
}

function DecisionCard({
  view,
  busy,
  remote,
  passkey,
  selectable,
  selected,
  target,
  onSelect,
  onAnswer,
}: {
  view: DecisionViewJson;
  busy: boolean;
  /** The page is open over Tailscale. */
  remote: boolean;
  /** A passkey is registered for this page. */
  passkey: boolean;
  /** The card can join one signed answer to several trust decisions. */
  selectable: boolean;
  selected: boolean;
  /** The decision the address names (?id=): its card is marked. */
  target: boolean;
  onSelect: (checked: boolean) => void;
  onAnswer: (chosen: string, note: string) => void;
}) {
  const d = view.decision;
  const p = d.posted;
  const [note, setNote] = useState(d.answer?.note ?? "");
  const open = d.status !== "withdrawn" && d.acted === undefined;
  // Over Tailscale with no passkey registered for this page, signed answers are given on the localhost page.
  const localhostOnly = remote && !passkey && view.needsSignature;
  // Over Tailscale the server refuses to withdraw a decision whose answer needs a passkey.
  const localhostWithdraw = remote && view.needsSignature;
  const chosen = d.answer?.chosen;
  const blind = d.blindPick;
  const ordered = [...p.options].sort((a, b) => (a.id === p.recommended ? -1 : b.id === p.recommended ? 1 : 0));
  const signed = view.signature.state === "signed";
  const [expanded, setExpanded] = useState(false);
  const questionId = useId();
  const related = view.related !== undefined && view.related.length > 0;
  if (groupOf(view) === "answered" && !expanded) return <AnsweredCard view={view} target={target} onExpand={() => setExpanded(true)} />;

  return (
    <article
      className={`${open ? "decision-card" : "decision-card decision-card-done"}${target ? " decision-card-target" : ""}`}
      aria-label={p.question}
      aria-current={target ? "true" : undefined}
      data-decision={p.id}
    >
      <h2 id={questionId}>{p.question}</h2>
      <p className="decision-meta">
        {/* The Related bar below names the track, ticket and PR when the server sends it; without it, this line does. */}
        {related ? (
          <>asked by {p.session}</>
        ) : (
          <>
            {p.track}
            {p.ticket !== undefined && ` · ${p.ticket}`}
            {p.pr !== undefined && ` · PR ${p.pr}`} · asked by {p.session}
          </>
        )}{" "}
        · {new Date(d.postedAt).toLocaleString()}
      </p>
      <RelatedBar links={view.related} label={`Related to ${p.id}`} className="decision-related" />
      <div className="decision-badges">
        {p.askFirst !== undefined && <Badge tone="warn">{`asks first: ${p.askFirst}${view.needsSignature ? " (passkey)" : ""}`}</Badge>}
        {p.important && <Badge>important</Badge>}
        {blind?.state === "done" && (
          <Badge tone={blind.picked === p.recommended ? "good" : "bad"}>{blind.picked === p.recommended ? "second pick agrees" : "second pick disagrees"}</Badge>
        )}
        {d.status === "withdrawn" && <Badge>withdrawn</Badge>}
        {d.acted !== undefined && <Badge>acted on</Badge>}
        {d.answer !== undefined && view.needsSignature && <Badge tone={signed ? "good" : "bad"}>{signed ? "signed" : "not signed"}</Badge>}
      </div>
      {selectable && (
        <label className="toggle">
          <input type="checkbox" checked={selected} disabled={busy} aria-describedby={questionId} onChange={(e) => onSelect(e.target.checked)} /> Select for one signed answer
        </label>
      )}
      <h3>Why you</h3>
      <p>{p.why}</p>
      <h3>What was checked</h3>
      <ul className="decision-evidence">
        {p.evidence.map((e, i) => (
          <li key={i}>
            {e.fact} <span className="decision-source">({e.source})</span>
          </li>
        ))}
      </ul>
      <h3>Recommendation</h3>
      <p>{p.recommendedBecause}</p>
      {blind?.state === "done" && (
        <>
          <h3>Second, blind pick</h3>
          <p>
            {blind.picked}: {blind.reason}
          </p>
        </>
      )}
      {blind?.state === "pending" && <p className="decision-meta">The second, blind pick is still running.</p>}
      {blind?.state === "failed" && <p className="decision-meta">The second pick failed: {blind.error}</p>}
      <h3>Options</h3>
      {ordered.map((o) => (
        <div key={o.id} className={["decision-option", o.id === p.recommended ? "decision-option-recommended" : "", o.id === chosen ? "decision-option-chosen" : ""].join(" ").trim()}>
          <p className="decision-option-label">
            {o.label}
            {o.id === p.recommended && " (recommended)"}
            {o.id === chosen && " (your answer)"}
          </p>
          <p>{o.effect}</p>
          <p className="decision-option-example">Example: {o.example}</p>
          {open && !localhostOnly && (
            <Button
              variant={o.id === p.recommended ? "primary" : "secondary"}
              disabled={busy}
              onClick={() => {
                setExpanded(false);
                onAnswer(o.id, note);
              }}
            >
              {view.needsSignature ? "Sign: " : "Choose: "}
              {o.label}
            </Button>
          )}
        </div>
      ))}
      {open && localhostOnly && <p className="notice">This answer needs your passkey. Register one for this page (above), or give it on the localhost page of the machine Klyro runs on.</p>}
      {open && !localhostOnly ? (
        <TextField multiline label="Note for the session" placeholder="Optional" className="decision-note" value={note} onChange={(e) => setNote(e.target.value)} />
      ) : (
        d.answer?.note && <p className="decision-meta">Note: {d.answer.note}</p>
      )}
      <p className="decision-meta">Meanwhile: {p.meanwhile}</p>
      {d.status === "open" && (localhostWithdraw ? <p className="decision-meta">A decision that needs your passkey is withdrawn only on the localhost page of the machine Klyro runs on.</p> : <Withdraw id={p.id} />)}
      {d.withdrawn !== undefined && <p className="decision-meta">Withdrawn: {d.withdrawn.reason}</p>}
    </article>
  );
}

/** Takes an open decision back, as `klyro decision withdraw` does; a late answer is then refused. */
function Withdraw({ id }: { id: string }) {
  const { ask } = useActions();
  return (
    <Button
      variant="secondary"
      size="sm"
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
