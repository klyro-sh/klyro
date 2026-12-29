import { shellQuote } from "../../../../src/text";
import type { CommandFields } from "../../../../src/web/shared-environments";
import { Badge } from "../../components";
import { visibleParts } from "../../visible-text";
import { type CommandVariable, placeWords } from "./words";

/** A text of a broker command as it is: in quotes when it holds more than plain characters, and each character nobody sees as its escape, in a mark that typed text cannot have. */
export function Exact({ text }: { text: string }) {
  return <code className="environments-exact">{visibleParts(shellQuote(text)).map((part, i) => (part.escaped ? <mark key={i}>{part.text}</mark> : part.text))}</code>;
}

/** The arguments in order, each an item of its own. What the worker gives for a place stands outside the code, so no fixed text can look like one. */
export function Arguments({ args }: { args: CommandFields["args"] }) {
  if (args.length === 0) return <>none</>;
  return (
    <ol className="environments-args">
      {args.map((arg, i) => (
        <li key={i}>
          {typeof arg === "string" ? (
            <Exact text={arg} />
          ) : (
            <>
              {arg.prefix !== "" && <Exact text={arg.prefix} />} <Badge tone="accent">the worker gives</Badge> {placeWords(arg.kind)}
            </>
          )}
        </li>
      ))}
    </ol>
  );
}

export function Variable({ variable, secret }: CommandVariable) {
  return (
    <>
      <Exact text={variable} /> with the secret <Exact text={secret} />
    </>
  );
}
