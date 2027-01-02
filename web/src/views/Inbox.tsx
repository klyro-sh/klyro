import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { DecisionsResponse, DecisionViewJson, NowView } from "../../../src/web/shared";
import { ago, api } from "../api";
import { byTime } from "../by-time";
import { Button, ErrorState, ListDetail, ListRow, LoadingState, TextField } from "../components";
import { useInboxCount } from "../counts";
import { groupOf, kindOf } from "../decision-groups";
import { useIdentity } from "../identity";
import { useNarrow } from "../narrow";
import { registerPasskey, signWithPasskey } from "../passkey";
import { useTrackNames } from "../track-names";
import { type Polled, usePoll } from "../usePoll";
import { CheckNow } from "./inbox/CheckNow";
import { DecisionDetail, type Status } from "./inbox/DecisionDetail";
import { covers, GONE, headingOf, isItemId, type Item, itemsOf, metaOf, needCount } from "./inbox/items";
import { Moving } from "./inbox/Moving";
import { movingTickets } from "./inbox/moving-tickets";
import { NeedDetail } from "./inbox/NeedDetail";
import { NothingWaits } from "./inbox/NothingWaits";
import { find, idOf } from "./inbox/open-decision";
import { useOpenId } from "./inbox/open-id";
import { useOpenItem } from "./inbox/open-item";
import { useDecisions } from "./inbox/use-decisions";
import { useHeadingFocus } from "./inbox/use-heading-focus";
import { useOpenDecision } from "./inbox/use-open-decision";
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

/** One of the first group: an open decision, or an item. */
type Waiting = { readonly id: string; readonly since: string | undefined } & ({ readonly view: DecisionViewJson; readonly item?: never } | { readonly item: Item; readonly view?: never });

/** The read has answered or failed. */
const settled = ({ data, error }: Pick<Polled<unknown>, "data" | "error">) => data !== undefined || error !== undefined;

/**
 * Whether a decision can join one signed answer: an open trust decision this page
 * can sign. Over Tailscale with no passkey registered for the page, none can.
 */
function selectable(view: DecisionViewJson, list: DecisionsResponse): boolean {
  const localhostOnly = list.remote === true && !list.passkey && view.signOnPage;
  return view.decision.posted.askFirst === "trust-folder" && groupOf(view) === "open" && !localhostOnly;
}

/** The map without `key`; the same map when it has none. */
function without<V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

/** What needs the owner, as the Board reads it too: tickets and setup checks send no event, so it is also read every 30 seconds. */
async function readNow(): Promise<NowView> {
  const view = await api<NowView>("/api/now");
  // `api` gives {} for a success that is not Klyro's, and that must not read as "nothing needs you".
  if (!Array.isArray(view.needsYou)) throw new Error("The answer was not Klyro's.");
  return view;
}

/** What GET /now and the decisions list together, and which of it is open. */
function useInbox(past: boolean) {
  const now = usePoll(readNow, 30_000, { always: true });
  const entries = now.data?.needsYou;
  const decisions = useDecisions();
  const { first, data } = decisions;
  // The server sends the newest first.
  const open = (data?.decisions ?? [])
    .filter((v) => groupOf(v) === "open")
    .reverse()
    .sort((a, b) => byTime(a.decision.postedAt, b.decision.postedAt));
  const items = useMemo(() => itemsOf(entries ?? [], data?.decisions ?? []), [entries, data]);
  /** The open decisions and the items, oldest first. */
  const waiting: Waiting[] = [...open.map((view) => ({ id: idOf(view), since: view.decision.postedAt, view })), ...items.map((item) => ({ id: item.id, since: item.since, item }))].sort((a, b) =>
    byTime(a.since, b.since),
  );
  // A decision that only GET /now knows of is one more that waits, but in no list here.
  const missed = (entries ?? []).some((entry) => entry.kind === "decision" && find(data, entry.id) === undefined);
  const whole = first.error === undefined && now.error === undefined && now.data?.sessionsError === undefined && !missed;

  const { openId, choose, close } = useOpenId({ loaded: settled(first) && settled(now), oldest: waiting[0]?.id });
  const [sought, setSought] = useState<string>();
  // Only until the newest read lands. Set while rendering, so that no frame shows the old one.
  if (sought !== undefined && !now.loading) setSought(undefined);
  const rereading = sought !== undefined && sought === openId && now.loading;
  const openItem = useOpenItem({ openId, items, entries, decisions: data?.decisions, rereading });
  const openDecision = useOpenDecision({ openId, data, past });
  const { view } = openDecision;
  const opened = view !== undefined || openItem.item !== undefined;
  // The address names one that the page has not looked up yet.
  const lookingUp = !opened && openId !== undefined && (isItemId(openId) ? entries === undefined || rereading : !openDecision.unknown);

  return {
    decisions,
    now,
    list: { waiting, open, items, count: needCount(waiting.length, { answered: data !== undefined && entries !== undefined, whole }) },
    openItem,
    openDecision,
    /** What GET /now lists that the open decision stands for. */
    entry: view === undefined ? undefined : entries?.find((entry) => covers(view, entry)),
    /** What moves without the owner. */
    moving: movingTickets(now.data, data?.decisions ?? []),
    /** The id of what shows as open. */
    shownId: opened ? openId : undefined,
    /** Nothing is open or about to be. */
    closed: !opened && !lookingUp,
    /** The id the address names, or that of what opened by itself. */
    openId,
    choose,
    /** Reads GET /now at once for an item that the page may not know yet. */
    seek(id: string) {
      setSought(id);
      void now.reload();
    },
    close,
  };
}

export function Inbox() {
  const signIn = useIdentity().view?.signIn === true;
  const { nameOf } = useTrackNames();
  const [past, setPast] = useState(false);
  const { decisions: reads, now, list, openItem, openDecision, entry, moving, shownId: openedId, openId: namedId, closed, choose, seek, close } = useInbox(past);
  const { first, data, accept } = reads;
  const { waiting, open, items, count } = list;
  const { item, itemGone, itemUnknown } = openItem;
  const { view, current, unknown, pastOnes, olderError, reloadOlder } = openDecision;
  useInboxCount(count);
  const heading = useRef<HTMLHeadingElement>(null);
  const { onBack } = useHeadingFocus(heading, openedId);
  const narrow = useNarrow();
  const head = useRef<HTMLDivElement>(null);
  // What a row of "Check now" opens, until it shows.
  const fromSummary = useRef<string>(undefined);
  // The dialog gave the focus back to "Check now", which an open item hides on a phone.
  useEffect(() => {
    const id = fromSummary.current;
    if (id === undefined || (openedId !== id && namedId === id)) return;
    fromSummary.current = undefined;
    const active = document.activeElement;
    // The item can come later, when the owner has gone on to something else.
    const free = active === null || active === document.body || head.current?.contains(active) === true;
    if (openedId === id && narrow && free) document.querySelector<HTMLElement>(".inbox .k-list-detail-back")?.focus();
  });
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
  // What "Next question" opens, whose question or title takes the focus as it shows.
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
      if (view.signOnPage) {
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
  /** Opens an item of the summary, or the decision that the list has in its place. */
  const openFromSummary = (entry: Item) => {
    const cover = data?.decisions.find((v) => covers(v, entry));
    const id = cover === undefined ? entry.id : idOf(cover);
    fromSummary.current = id;
    seek(id);
    show(id);
  };
  const nextOpen = open.find((v) => idOf(v) !== openId && !selected.has(idOf(v)));
  const next = nextOpen === undefined ? items[0]?.id : idOf(nextOpen);
  const itemRow = (i: Item) => (
    <li key={i.id}>
      <ListRow
        title={i.title ?? i.text}
        meta={metaOf(i, nameOf)}
        status={i.since !== undefined ? ago(i.since) : undefined}
        chosen={i.id === item?.id}
        onClick={() => show(i.id)}
      />
    </li>
  );
  const row = (v: DecisionViewJson) => {
    const id = idOf(v);
    const age = ago(v.decision.postedAt);
    return (
      <li key={id}>
        <ListRow
          title={v.decision.posted.question}
          meta={`${kindOf(v)}, ${v.decision.posted.triage === true ? "Triage" : nameOf(v.decision.posted.track)}`}
          status={selected.has(id) ? `Selected, ${age}` : age}
          chosen={id === openId}
          onClick={() => show(id)}
        />
      </li>
    );
  };
  const looking = now.data === undefined && now.error === undefined;
  const groups = [
    { title: "Answered, not acted on yet", views: (data?.decisions ?? []).filter((v) => groupOf(v) === "answered") },
    { title: "Past answers", views: past ? pastOnes : [] },
  ].filter((group) => group.views.length > 0);
  const rowsToChoose = waiting.length > 0 || groups.length > 0;

  return (
    <section className={view === undefined && item === undefined ? "view inbox" : "view inbox inbox-open"}>
      <div ref={head} className="view-head">
        <h1 ref={heading} tabIndex={-1}>
          {headingOf(count)}
        </h1>
        <div className="head-tools">
          <CheckNow onOpen={openFromSummary} />
          <Button variant="text" aria-pressed={past} onClick={() => setPast(!past)}>
            Past answers
          </Button>
        </div>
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
      {now.error !== undefined && <ErrorState title="Could not read what else needs you" message={now.error} onRetry={now.reload} />}
      {now.data?.sessionsError !== undefined && <ErrorState title="Could not list sessions" message={now.data.sessionsError} />}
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
      {itemUnknown && <p className="muted">{GONE}</p>}
      {data === undefined && now.data === undefined && (first.error === undefined || now.error === undefined) && <LoadingState />}
      {count === 0 && closed && <NothingWaits />}
      {(data !== undefined || now.data !== undefined) && (
        <ListDetail
          shape="detail"
          className={closed && !rowsToChoose ? "inbox-alone" : undefined}
          listLabel="Inbox list"
          detailLabel="Chosen item"
          list={
            <>
              {waiting.length > 0 && <Group title={undefined}>{waiting.map((w) => (w.view !== undefined ? row(w.view) : itemRow(w.item)))}</Group>}
              {looking && <p className="muted">Looking for what else needs you…</p>}
              {groups.map((group) => (
                <Group key={group.title} title={group.title}>
                  {group.views.map(row)}
                </Group>
              ))}
              <Moving tickets={moving} />
            </>
          }
          empty={rowsToChoose && <p className="muted">Choose one to see it here.</p>}
          detail={
            item !== undefined ? (
              <NeedDetail key={item.id} item={item} gone={itemGone} arriving={arriving} />
            ) : view !== undefined && data !== undefined && (
              <DecisionDetail
                key={openId}
                view={view}
                entry={entry}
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
                  next === undefined
                    ? undefined
                    : () => {
                        show(next);
                        arriving.current = next;
                      }
                }
                arriving={arriving}
              />
            )
          }
          onClose={() => {
            onBack();
            close();
          }}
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
