import { type ReactNode, useId } from "react";
import { type Line, RowMore, rowText } from "./SettingRow";
import "./settings.css";

export interface ActionRowProps {
  /** What the row shows as its name; it may hold marks. */
  name: ReactNode;
  /** The name as plain text, for a device its label, and for its passkey the start of the id too: what its More is about. */
  about: string;
  sentence?: ReactNode;
  /** What the owner must see without a press. */
  lines?: readonly Line[] | undefined;
  /** The button at the right of the text. It gets the ids of the sentence and the lines, which describe it; undefined when the row has neither. */
  action?: ((describedBy: string | undefined) => ReactNode) | undefined;
  /** What stands below the text in the row's full width; it gets the same ids. */
  under?: ((describedBy: string | undefined) => ReactNode) | undefined;
  /** What is one press away; with none the row has no More. */
  more?: ReactNode;
}

/** A row that does something in place of holding a setting, such as Sign out: it looks as a setting's row does, and has no address. */
export function ActionRow({ name, about, sentence, lines = [], action, under, more }: ActionRowProps) {
  const { text, describedBy } = rowText(useId(), name, sentence, lines);
  const ids = describedBy === "" ? undefined : describedBy;
  return (
    <div className={`setting-row ${action === undefined ? "setting-row-parts" : "setting-row-action"}`}>
      {text}
      {action !== undefined && <div className="setting-control">{action(ids)}</div>}
      {under !== undefined && <div className="setting-under">{under(ids)}</div>}
      {more !== undefined && <RowMore about={about}>{more}</RowMore>}
    </div>
  );
}
