import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { DecisionsResponse, DecisionViewJson, NowView } from "../../../src/web/shared";
import { ago, api, read } from "../api";
import { Button, ErrorState, ListDetail, ListRow, LoadingState, TextField, useChosen } from "../components";
import { groupOf, kindOf } from "../decision-groups";
import { useIdentity } from "../identity";
import { useNarrow } from "../narrow";
import { registerPasskey, signWithPasskey } from "../passkey";
import { useTrackNames } from "../track-names";
import { type Polled, usePoll } from "../usePoll";
import { useInboxCount } from "../counts";
import { DecisionDetail, type Status } from "./inbox/DecisionDetail";
import { byTime, covers, headingOf, isItemId, type Item, itemsOf, needCount } from "./inbox/items";
import { ASKED, GONE, NeedDetail } from "./inbox/NeedDetail";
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

/** One of the first group: an open decision, or an item. */
type Waiting = { readonly id: string; readonly since: string | undefined } & ({ readonly view: DecisionViewJson; readonly item?: never } | { readonly item: Item; readonly view?: never });

/** The read has answered or failed. */
const settled = ({ data, error }: Pick<Polled<unknown>, "data" | "error">) => data !== undefined || error !== undefined;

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

/** What needs the owner, as the Board reads it too: tickets and setup checks send no event, so it is also read every 30 seconds. */
async function readNow(): Promise<NowView> {
  const view = await api<NowView>("/api/now");
  // `api` gives {} for a success that is not Klyro's, and that must not read as "nothing needs you".
  if (!Array.isArray(view.needsYou)) throw new Error("The answer was not Klyro's.");
  return view;
}

/**
 * The reads, what they list, and the open decision or item. Of the two reads of decisions the first read holds every open and answered decision; the second, of the
 * newest 100 of all, only gives the past ones and an open decision that the first does not have.
 */
function useInbox(past: boolean) {
  const now = usePoll(readNow, 30_000, { always: true });
  const entries = now.data?.needsYou;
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

  const chosen = useChosen("id");
  const narrow = useNarrow();
  const [storedAuto, setAuto] = useState<Auto>(undefined);
  const auto = autoAfter(storedAuto, { named: chosen.id !== undefined, loaded: settled(first) && settled(now), narrow, oldest: waiting[0]?.id });
  // Set while rendering, so that no frame shows the old one.
  if (auto !== storedAuto) setAuto(auto);
  const openId = chosen.id ?? auto ?? undefined;

  const itemId = openId !== undefined && isItemId(openId) ? openId : undefined;
  const listedItem = items.find((i) => i.id === itemId);
  const [lastItem, setLastItem] = useState<Item>();
  // Kept for when it leaves the answer. The items are made once per answer, so setting it while rendering settles in one pass.
  if (listedItem !== undefined && listedItem !== lastItem) setLastItem(listedItem);
  const item = listedItem ?? (lastItem?.id === itemId ? lastItem : undefined);

  // Which decision took the open item over. Kept, since a signed answer about a folder trust takes the entry that names it out of GET /now.
  const cover = item === undefined || listedItem !== undefined ? undefined : data?.decisions.find((v) => covers(v, entries?.find((entry) => entry.id === itemId) ?? item));
  const [lastCover, setLastCover] = useState<{ readonly item: string; readonly decision: string }>();
  if (item !== undefined && cover !== undefined && (lastCover?.item !== item.id || lastCover.decision !== idOf(cover))) setLastCover({ item: item.id, decision: idOf(cover) });
  const kept = lastCover !== undefined && lastCover.item === itemId ? find(data, lastCover.decision) : undefined;
  const asked = cover !== undefined || (kept !== undefined && groupOf(kept) !== "past");

  // No decision's id is an item's, so it is never looked for among them.
  const id = itemId === undefined ? openId : undefined;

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
    now,
    waiting,
    items,
    count: needCount(waiting.length, { answered: data !== undefined && entries !== undefined, whole }),
    item,
    /** What the open item says once it left the items. */
    itemGone: item === undefined || listedItem !== undefined ? undefined : asked ? ASKED : GONE,
    /** GET /now has answered and has nothing by the item's id in the address. */
    itemUnknown: itemId !== undefined && item === undefined && entries !== undefined && !entries.some((entry) => entry.id === itemId),
    /** What GET /now lists that the open decision stands for. */
    entry: view === undefined ? undefined : entries?.find((entry) => covers(view, entry)),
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
  const { first, data, now, waiting, items, count, item, itemGone, itemUnknown, entry, accept, open, pastOnes, olderError, reloadOlder, view, current, unknown, choose, close } = useInbox(past);
  useInboxCount(count);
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
  const nextOpen = open.find((v) => idOf(v) !== openId && !selected.has(idOf(v)));
  const next = nextOpen === undefined ? items[0]?.id : idOf(nextOpen);
  const itemRow = (i: Item) => (
    <li key={i.id}>
      <ListRow
        title={i.title ?? i.text}
        meta={[i.label, i.track !== undefined ? nameOf(i.track) : undefined].filter((part) => part !== undefined).join(", ") || undefined}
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
          meta={`${kindOf(v)}, ${nameOf(v.decision.posted.track)}`}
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

  return (
    <section className={view === undefined && item === undefined ? "view inbox" : "view inbox inbox-open"}>
      <div className="view-head">
        <h1>{headingOf(count)}</h1>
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
      {(data !== undefined || now.data !== undefined) && (
        <ListDetail
          shape="detail"
          listLabel="What needs you"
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
            </>
          }
          empty={(waiting.length > 0 || groups.length > 0) && <p className="muted">Choose one to see it here.</p>}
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
