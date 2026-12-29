import { CommandText } from "../../command-text";

/** Why a form or a dialog of the page got no further, with the commands in it to copy; nothing without a text. */
export function Refused({ text }: { text: string | undefined }) {
  if (text === undefined) return null;
  return (
    <p className="status error" role="alert">
      <CommandText text={text} />
    </p>
  );
}
