import type { MouseEvent } from "react";
import { LinkRow } from "../../components";
import { sectionHref, SECTIONS } from "./areas";

/** The sections as a phone lists them: a row each, with what the section holds. */
export function SectionList({ go }: { go: (event: MouseEvent<HTMLAnchorElement>, href: string) => void }) {
  return (
    <div className="setting-sections">
      {SECTIONS.map(({ id, label, holds }) => (
        <LinkRow key={id} data-section={id} label={label} value={holds} to={sectionHref(id)} stacked onClick={(e) => go(e, sectionHref(id))} />
      ))}
    </div>
  );
}
