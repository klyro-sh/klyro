import { Fragment, type RefObject, useEffect, useId, useRef } from "react";
import type { NeedItem, NeedParts, NeedRelease } from "../../../../src/web/shared";
import type { OwnerAction } from "../../../../src/web/shared-actions";
import { ActionButton } from "../../action-button";
import { useActions } from "../../action-dialog";
import { LinkRow } from "../../components";
import { CopyButton, CopyGroup } from "../../copy-button";
import { FocusKeeper } from "../../focus-keeper";
import { RelatedBar } from "../../related";
import type { Item } from "./items";

const HEALTH = "/system?tab=health";
const ACCESS = "/settings?section=access";
const UPDATES = "/system?tab=updates";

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
    <FocusKeeper
      keeps={(at) => heading.current?.closest("article")?.contains(at) === true || at.closest('.k-row[aria-pressed="true"]') !== null}
      target={() => heading.current}
    >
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
            {item.parts === undefined && <ItemLink link={item.link} full={canAct} />}
            {item.command !== undefined && <Command command={item.command} />}
          </>
        )}
        {item.kind === "release" && <ReleaseDetails release={item.release} gone={gone !== undefined} />}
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
        <ActionButton key={[a.id, a.session, a.issue, a.status, a.notice].join(" ")} action={a} primary={i === main} />
      ))}
    </div>
  );
}

const TYPE_WORDS: Record<NeedRelease["entries"][number]["type"], string> = { feature: "New", fix: "Fix", change: "Change" };

/** What the release that is due would bring: the version to use, the commands for the tag while the item is there, then the changelog entries, whose texts come from pull requests. */
function ReleaseDetails({ release, gone }: { release: NeedRelease | undefined; gone: boolean }) {
  if (release === undefined) return <p>What the release would bring is not known yet.</p>;
  const { version, sentences, commands = [], sinceRelease, entries, more } = release;
  return (
    <>
      <h3>Version {version}</h3>
      {sentences.map((sentence) => (
        <p key={sentence}>{sentence}</p>
      ))}
      {!gone && (
        <CopyGroup>
          {commands.map(({ title, command }) => (
            <Fragment key={title}>
              <p>{title}:</p>
              <div className="inbox-command">
                <code>{command}</code>
                <div className="inbox-command-copy">
                  <CopyButton text={command} label={`Copy: ${title}`} />
                </div>
              </div>
            </Fragment>
          ))}
        </CopyGroup>
      )}
      <h3>{sinceRelease ? "Merged since the last release" : "Merged so far"}</h3>
      {entries.length === 0 ? (
        <p>No changelog entry.</p>
      ) : (
        <ul className="inbox-need-reason">
          {entries.map(({ type, security, by, text }, i) => (
            <li key={i}>
              {TYPE_WORDS[type]}
              {security && ", security fix"}, {by.startsWith("#") ? "pull request" : "commit"} {by}: {text}
            </li>
          ))}
        </ul>
      )}
      {more > 0 && <p>And {more} more.</p>}
    </>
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

/** Where to deal with the item. `full` is whether this listener serves the System and Settings pages. */
function ItemLink({ link, full }: { link: string | undefined; full: boolean }) {
  const target = needHref(link);
  if (target === undefined) return null;
  // Its button says already that this is done on Klyro's Mac.
  if (target.href === ACCESS) return full ? <LinkRow label="Open Access" to={ACCESS} /> : null;
  if (target.href === UPDATES) return full ? <LinkRow label="Open Updates" to={UPDATES} /> : null;
  if (target.href !== HEALTH) return <LinkRow label="Open its page" to={target.href} />;
  return full ? <LinkRow label="Open Health" to={HEALTH} /> : <p className="muted">Health is on Klyro's Mac.</p>;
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
