import { createContext, Fragment, type ReactNode, useContext, useMemo } from "react";
import { type Command, countCommands, type InlinePart, isCopyable, type List, type Paragraph, readBlocks, readInline, type TextBlock } from "../../../../src/decisions/decision-text";
import { CopyButton, CopyGroup } from "../../copy-button";
import { linkTarget } from "../../link-target";
import { visibleText } from "../../visible-text";

/** The number of each text's first command, by the text's name; undefined while the decision shows one command or none. */
const NumbersContext = createContext<ReadonlyMap<string, number> | undefined>(undefined);

/** A text the open decision shows, with a name no other one of it has. */
export type NamedText = readonly [name: string, text: string];

/** Holds the open decision's texts. `texts` are those it shows with all formatting, in the order of the page, which numbers their commands. */
export function DecisionTexts({ texts, children }: { texts: readonly NamedText[]; children: ReactNode }) {
  const numbers = new Map<string, number>();
  let next = 1;
  for (const [name, text] of texts) {
    numbers.set(name, next);
    next += countCommands(readBlocks(text));
  }
  return (
    <NumbersContext value={next > 2 ? numbers : undefined}>
      <CopyGroup>{children}</CopyGroup>
    </NumbersContext>
  );
}

export interface DecisionTextProps {
  /** Its name in the `texts` of DecisionTexts. */
  name: string;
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
export function DecisionText({ name, text, id, className, before, after }: DecisionTextProps) {
  const blocks = useMemo(() => readBlocks(text), [text]);
  const first = useContext(NumbersContext)?.get(name);
  const leads = blocks[0]?.kind === "paragraph";
  const ends = blocks.at(-1)?.kind === "paragraph";
  return (
    <div id={id} className={className === undefined ? "inbox-text" : `inbox-text ${className}`}>
      {before !== undefined && !leads && <p>{before}</p>}
      {blocks.map((block, i) => {
        const number = first === undefined ? undefined : first + countCommands(blocks.slice(0, i));
        return (
          <Block key={i} block={block} number={number} before={i === 0 && leads ? before : undefined} after={i === blocks.length - 1 && ends ? after : undefined} />
        );
      })}
      {after !== undefined && !ends && <p>{after}</p>}
    </div>
  );
}

/** A decision's text on one line, with inline code and links. */
export function DecisionLine({ text }: { text: string }) {
  return <Inline parts={readInline(text)} />;
}

interface BlockProps<T extends TextBlock> {
  block: T;
  /** The number of its first command; undefined where commands have none. */
  number: number | undefined;
  before?: ReactNode;
  after?: ReactNode;
}

function Block({ block, number, before, after }: BlockProps<TextBlock>) {
  if (block.kind === "command") return <CommandBlock block={block} number={number} />;
  if (block.kind === "list") return <ListBlock block={block} number={number} />;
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

function ListBlock({ block, number }: BlockProps<List>) {
  const items = block.items.map((item, i) => {
    const start = number === undefined ? undefined : number + block.items.slice(0, i).reduce((n, { blocks }) => n + countCommands(blocks), 0);
    return (
      <li key={i} value={item.number}>
        {item.blocks.map((own, j) => (
          <Block key={j} block={own} number={start === undefined ? undefined : start + countCommands(item.blocks.slice(0, j))} />
        ))}
      </li>
    );
  });
  return block.numbered ? <ol>{items}</ol> : <ul>{items}</ul>;
}

function CommandBlock({ block: { command }, number }: BlockProps<Command>) {
  return (
    <div className="inbox-command">
      <code>{visibleText(command)}</code>
      <div className="inbox-command-copy">
        {isCopyable(command) ? (
          <CopyButton text={command} label={number === undefined ? "Copy command" : `Copy command ${number}`} />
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
