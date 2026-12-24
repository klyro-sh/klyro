import { Component, type ReactNode, type RefObject, useEffect, useId, useRef } from "react";
import type { NeedItem, NeedParts } from "../../../../src/web/shared";
import type { OwnerAction } from "../../../../src/web/shared-actions";
import { ActionButton } from "../../action-button";
import { useActions } from "../../action-dialog";
import { LinkRow } from "../../components";
import { RelatedBar } from "../../related";
import type { Item } from "./items";

export const GONE = "This no longer needs you.";
/** What it says instead when a decision in the list now asks the same. */
export const ASKED = "This is now a question in the list.";
const HEALTH = "/system?tab=health";

export interface NeedDetailProps {
  readonly item: Item;
  /** It is not among the items any more: it stays as it was last seen, with nothing to press. */
  readonly gone: string | undefined;
  /** The item whose title takes the focus as it shows. */
  readonly arriving: RefObject<string | undefined>;
}

/** The open item. Mount it with the item's id as its key. Every text of it is text, some of it from GitHub, a session's screen or an error. */
export function NeedDetail({ item, gone, arriving }: NeedDetailProps) {
  // The dialog's host renders its users again as the dialog closes, which FocusKeeper waits for.
  const { canAct } = useActions();
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const actions = item.actions ?? [];

  useEffect(() => {
    if (arriving.current !== item.id) return;
    arriving.current = undefined;
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "nearest" });
  }, [arriving, item.id]);

  return (
    <FocusKeeper to={heading}>
      <article className="inbox-need" aria-labelledby={titleId} data-item={item.id}>
        <div className="inbox-about">
          {item.label !== undefined && <p>{item.label}</p>}
          <RelatedBar links={item.related} label="Related" />
        </div>
        <h2 ref={heading} id={titleId} className="inbox-question" tabIndex={-1}>
          {item.title ?? item.text}
        </h2>
        {item.parts !== undefined ? <NeedBody parts={item.parts} link={item.link} /> : <p className="inbox-why">{item.text}</p>}
        {gone === undefined && (
          <>
            {actions.length > 0 && <Actions actions={actions} />}
            {!canAct && (actions.length > 0 || item.command !== undefined) && <p className="muted">Do this on Klyro's Mac.</p>}
            {item.parts === undefined && <ItemLink link={item.link} health={canAct} />}
            {item.command !== undefined && <Command command={item.command} />}
          </>
        )}
        <p className="status" role="status" aria-live="polite">
          {gone ?? ""}
        </p>
      </article>
    </FocusKeeper>
  );
}

/** The item's buttons. The first that does more than show the session is the main one. */
function Actions({ actions }: { actions: readonly OwnerAction[] }) {
  const main = actions.findIndex((a) => a.id !== "peek" && a.id !== "open-terminal");
  return (
    <div className="inbox-buttons inbox-actions">
      {actions.map((a, i) => (
        // By what it does, so that a button never turns into another one under the pointer or the focus.
        <ActionButton key={[a.id, a.session, a.issue, a.status].join(" ")} action={a} primary={i === main} />
      ))}
    </div>
  );
}

/** What only the item of a decision offers, beside that decision: its session's terminal, and the command that opens it. */
export function EntryExtras({ entry }: { entry: NeedItem }) {
  const terminals = (entry.actions ?? []).filter((a) => a.id === "open-terminal");
  return (
    <>
      {terminals.length > 0 && <Actions actions={terminals} />}
      {entry.command !== undefined && <Command command={entry.command} />}
    </>
  );
}

/** The terminal's way to it, to copy, beside the buttons (a trust prompt is never a dead end). */
function Command({ command }: { command: string }) {
  return (
    <p>
      <code className="command">{command}</code>
    </p>
  );
}

/** Where to deal with the item. `health` is whether this listener serves the Health page. */
function ItemLink({ link, health }: { link: string | undefined; health: boolean }) {
  const target = needHref(link);
  if (target === undefined) return null;
  if (target.href !== HEALTH) return <LinkRow label="Open its page" to={target.href} />;
  return health ? <LinkRow label="Open Health" to={HEALTH} /> : <p className="muted">Health is on Klyro's Mac.</p>;
}

/** Where the short PR ref may point: an https URL (a new tab) or a Klyro route (this tab). Re-checks the server's link; undefined means plain text. */
export function needHref(link: string | undefined): { readonly href: string; readonly tab: boolean } | undefined {
  if (link === undefined || !/^[\x21-\x7e]+$/.test(link)) return undefined;
  if (link.startsWith("/")) {
    const second = link[1];
    return second !== "/" && second !== "\\" && !link.startsWith("/api/") ? { href: link, tab: false } : undefined;
  }
  try {
    return new URL(link).protocol === "https:" ? { href: link, tab: true } : undefined;
  } catch {
    return undefined;
  }
}

/** A laid-out clerk item: its header with only the short PR ref as a link, then its reason one sentence per line. */
function NeedBody({ parts: p, link }: { parts: NeedParts; link: string | undefined }) {
  const t = needHref(link);
  const ref =
    t === undefined ? (
      <span>{p.ref}</span>
    ) : t.tab ? (
      <a href={t.href} target="_blank" rel="noopener noreferrer">
        {p.ref}
      </a>
    ) : (
      <a href={t.href}>{p.ref}</a>
    );
  return (
    <div className="inbox-need-body">
      <p className="inbox-need-head">
        {p.before}
        {ref}
        {p.after}
      </p>
      <ul className="inbox-need-reason">
        {p.reason.map((r, i) => (
          <li key={i}>{r}</li>
        ))}
      </ul>
    </div>
  );
}

interface FocusKeeperProps {
  readonly to: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}

const openDialog = () => document.querySelector("dialog[open]");

/**
 * Moves the focus to `to` when an update takes away what had it: a control in the children, or the pressed row of the
 * list. While the action dialog is open that is the control that opened it, and the focus moves once the dialog closes.
 * A class, since only getSnapshotBeforeUpdate sees the page as it was before React changes it.
 */
class FocusKeeper extends Component<FocusKeeperProps> {
  /** The last thing clicked outside a dialog: what opened the one that is open. Safari does not focus a clicked button. */
  private clicked: Element | null = null;
  private waiting = false;

  private readonly onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("dialog") == null) this.clicked = target;
  };

  override componentDidMount() {
    document.addEventListener("click", this.onClick, true);
  }

  override componentWillUnmount() {
    document.removeEventListener("click", this.onClick, true);
  }

  override getSnapshotBeforeUpdate(): Element | null {
    const at = openDialog() === null ? document.activeElement : this.clicked;
    const own = at !== null && (this.props.to.current?.closest("article")?.contains(at) === true || at.closest('.k-row[aria-pressed="true"]') !== null);
    return own ? at : null;
  }

  override componentDidUpdate(_props: FocusKeeperProps, _state: unknown, had: Element | null) {
    if (had !== null && !had.isConnected) this.waiting = true;
    if (!this.waiting || openDialog() !== null) return;
    this.waiting = false;
    this.props.to.current?.focus();
  }

  override render() {
    return this.props.children;
  }
}
