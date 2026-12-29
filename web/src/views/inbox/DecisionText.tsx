import { createContext, Fragment, type ReactNode, type RefObject, useContext, useId, useLayoutEffect, useMemo, useReducer, useState } from "react";
import { type Command, type InlinePart, isCopyable, type List, type Paragraph, readBlocks, readInline, type TextBlock } from "../../../../src/decisions/decision-text";
import { CopyButton, CopyGroup } from "../../copy-button";
import { linkTarget } from "../../link-target";
import { visibleText } from "../../visible-text";

interface Commands {
  /** The open decision's commands by their ids, in the order of the page. */
  ids: readonly string[];
  /** Says that a command came or went. */
  changed: () => void;
}

const CommandsContext = createContext<Commands>({ ids: [], changed: () => {} });

/** Holds the open decision's texts, all inside the element `within`, and numbers their commands as they stand there. */
export function DecisionTexts({ within, children }: { within: RefObject<HTMLElement | null>; children: ReactNode }) {
  const [ids, setIds] = useState<readonly string[]>([]);
  const [, changed] = useReducer((n: number) => n + 1, 0);
  const commands = useMemo(() => ({ ids, changed }), [ids]);
  // After every render, and before the browser paints: the page's own order is the only one there is. A command that comes
  // or goes asks for a render, since a part of the page with a state of its own can show or hide one without this.
  useLayoutEffect(() => {
    const now = [...(within.current?.querySelectorAll<HTMLElement>("[data-command]") ?? [])].flatMap((el) => el.dataset.command ?? []);
    if (now.length !== ids.length || now.some((id, i) => id !== ids[i])) setIds(now);
  });
  return (
    <CommandsContext value={commands}>
      <CopyGroup>{children}</CopyGroup>
    </CommandsContext>
  );
}

export interface DecisionTextProps {
  text: string;
  id?: string | undefined;
  className?: string | undefined;
  /** The page's own words before the text. */
  before?: ReactNode;
  /** The page's own words after it. */
  after?: ReactNode;
}

/**
 * A decision's text with its paragraphs, lists, commands, inline code and links to GitHub (src/decisions/decision-text.ts).
 * All else in it is plain text, with every unseen character shown.
 */
export function DecisionText({ text, id, className, before, after }: DecisionTextProps) {
  const blocks = useMemo(() => readBlocks(text), [text]);
  const leads = blocks[0]?.kind === "paragraph";
  const ends = blocks.at(-1)?.kind === "paragraph";
  return (
    <div id={id} className={className === undefined ? "inbox-text" : `inbox-text ${className}`}>
      {before !== undefined && !leads && <p>{before}</p>}
      {blocks.map((block, i) => (
        <Block key={i} block={block} before={i === 0 && leads ? before : undefined} after={i === blocks.length - 1 && ends ? after : undefined} />
      ))}
      {after !== undefined && !ends && <p>{after}</p>}
    </div>
  );
}

/** A decision's text on one line, with inline code and links. */
export function DecisionLine({ text }: { text: string }) {
  return <Inline parts={readInline(text)} />;
}

function Block({ block, before, after }: { block: TextBlock; before?: ReactNode; after?: ReactNode }) {
  if (block.kind === "command") return <CommandBlock block={block} />;
  if (block.kind === "list") return <ListBlock block={block} />;
  return <ParagraphBlock block={block} before={before} after={after} />;
}

function ParagraphBlock({ block, before, after }: { block: Paragraph; before?: ReactNode; after?: ReactNode }) {
  return (
    <p>
      {before !== undefined && <>{before} </>}
      {block.lines.map((parts, i) => (
        <Fragment key={i}>
          {i > 0 && <br />}
          <Inline parts={parts} />
        </Fragment>
      ))}
      {after !== undefined && <> {after}</>}
    </p>
  );
}

function ListBlock({ block }: { block: List }) {
  const items = block.items.map((item, i) => (
    <li key={i} value={item.number}>
      {item.blocks.map((own, j) => (
        <Block key={j} block={own} />
      ))}
    </li>
  ));
  return block.numbered ? <ol>{items}</ol> : <ul>{items}</ul>;
}

function CommandBlock({ block: { command } }: { block: Command }) {
  const id = useId();
  const { ids, changed } = useContext(CommandsContext);
  useLayoutEffect(() => {
    changed();
    return changed;
  }, [changed]);
  return (
    <div className="inbox-command" data-command={id}>
      <code>{visibleText(command)}</code>
      <div className="inbox-command-copy">
        {isCopyable(command) ? (
          <CopyButton text={command} label={ids.length > 1 ? `Copy command ${ids.indexOf(id) + 1}` : "Copy command"} />
        ) : (
          "No Copy: this command holds characters that cannot be seen or are easy to mistake."
        )}
      </div>
    </div>
  );
}

function Inline({ parts }: { parts: readonly InlinePart[] }) {
  return parts.map((part, i) => {
    const shown = visibleText(part.text);
    if (part.kind === "code") {
      return (
        <code key={i} className="inbox-code">
          {shown}
        </code>
      );
    }
    const target = part.kind === "link" ? linkTarget(part.href) : undefined;
    if (target?.open !== "tab") return <Fragment key={i}>{shown}</Fragment>;
    return (
      <a key={i} href={target.href} target="_blank" rel="noopener noreferrer">
        {shown}
      </a>
    );
  });
}
