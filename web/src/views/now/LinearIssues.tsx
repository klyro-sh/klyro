import { useState } from "react";
import type { LinearIndex } from "../../../../src/web/shared";
import { ago } from "../../api";

export function LinearIssues({ index }: { index: LinearIndex }) {
  const [query, search] = useState("");
  const [status, filter] = useState("");
  const [limit, show] = useState(8);
  const rows = index.issues.filter(i => (!status || i.status === status) &&
    [i.id, i.title, i.parentId].some(s => s?.toLowerCase().includes(query.trim().toLowerCase())));
  const base = "https://linear.app/" + index.workspace + "/issue/";
  return <section aria-labelledby="linear-heading">
    <h2 id="linear-heading">Linear · {index.prefix}</h2>
    <p className="muted">{index.repo} · Snapshot from {ago(index.at)} · {rows.length} issues</p>
    <div className="add-track">
      <input type="search" aria-label="Search Linear issues" placeholder="Search title, issue or parent"
        value={query} onChange={e => { search(e.target.value); show(8); }} />
      <select aria-label="Linear status" value={status} onChange={e => { filter(e.target.value); show(8); }}>
        <option value="">All statuses</option>
        {[...new Set(index.issues.map(i => i.status))].sort().map(s => <option key={s}>{s}</option>)}
      </select>
    </div>
    <ul className="needs">
      {rows.slice(0, limit).map(i => <li key={i.id}>
        <a href={base + i.id} target="_blank" rel="noreferrer">{i.id} · {i.title}</a>
        <span className="muted">{i.status}{i.parentId && <> · <a href={base + i.parentId}>{i.parentId}</a></>}</span>
      </li>)}
    </ul>
    {rows.length > limit && <button className="secondary small-button" onClick={() => show(limit + 20)}>Show more</button>}
  </section>;
}
