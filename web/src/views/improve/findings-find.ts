import type { FindingRow } from "../../../../src/web/shared-admin";
import type { SelectOption } from "../../components";

/**
 * How the findings on System > Improve are found and grouped: the counts, the
 * choices, and which findings the filters and the search keep. A session wrote
 * their text, so it is only compared as text.
 */

/** The priorities a finding can have, in the order the page names them. */
const PRIORITIES: ReadonlyArray<readonly [priority: string, words: string]> = [
  ["low", "Low"],
  ["unrated", "Not rated"],
  ["lowest", "Lowest"],
];

/** A priority as the page writes it; one the page does not know stays as it was sent. */
export const priorityWords = (priority: string): string => PRIORITIES.find(([known]) => known === priority)?.[1] ?? priority;

/** How often each value stands in `values`. */
function countsOf(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

/** The known priorities in their order, then any other as it came. */
function inOrder(priorities: Iterable<string>): string[] {
  const known = PRIORITIES.map(([priority]) => priority);
  const given = new Set(priorities);
  return [...known.filter((priority) => given.has(priority)), ...[...given].filter((priority) => !known.includes(priority))];
}

/** "119 open: 80 low, 30 not rated, 9 lowest". */
export function countLine(rows: readonly FindingRow[]): string {
  const counts = countsOf(rows.map((row) => row.priority));
  const parts = inOrder(counts.keys()).map((priority) => {
    const known = PRIORITIES.find(([name]) => name === priority);
    return `${counts.get(priority) ?? 0} ${known === undefined ? priority : known[1].toLowerCase()}`;
  });
  return `${rows.length} open: ${parts.join(", ")}`;
}

// ---- The filters ----

/** What is picked and typed; an empty part asks for any. */
export interface FindingFilters {
  readonly repo: string;
  readonly priority: string;
  readonly search: string;
}
export const NO_FILTERS: FindingFilters = { repo: "", priority: "", search: "" };

const wordsOf = (search: string): string[] => search.toLowerCase().split(/\s+/).filter((word) => word !== "");

/** What the filters ask for, the same text for the same question; undefined when they ask for nothing. */
export function askedFor({ repo, priority, search }: FindingFilters): string | undefined {
  const words = wordsOf(search);
  return repo === "" && priority === "" && words.length === 0 ? undefined : JSON.stringify([repo, priority, words]);
}

/** What each dropdown offers: what the open findings have, and what is picked, which a later read may no longer have. Each with its number of open findings, whatever the other filters are. */
export function choicesOf(rows: readonly FindingRow[], picked: FindingFilters): { readonly repos: readonly SelectOption[]; readonly priorities: readonly SelectOption[] } {
  const repos = countsOf(rows.map((row) => row.repo));
  const priorities = countsOf(rows.map((row) => row.priority));
  const withPicked = (values: Iterable<string>, value: string) => new Set(value === "" ? values : [...values, value]);
  return {
    repos: [
      { value: "", label: `All repos (${rows.length})` },
      ...[...withPicked(repos.keys(), picked.repo)].sort((a, b) => a.localeCompare(b)).map((repo) => ({ value: repo, label: `${repo} (${repos.get(repo) ?? 0})` })),
    ],
    priorities: [
      { value: "", label: `All priorities (${rows.length})` },
      ...inOrder(withPicked(priorities.keys(), picked.priority)).map((priority) => ({ value: priority, label: `${priorityWords(priority)} (${priorities.get(priority) ?? 0})` })),
    ],
  };
}

function matches(row: FindingRow, { repo, priority }: FindingFilters, words: readonly string[]): boolean {
  if ((repo !== "" && row.repo !== repo) || (priority !== "" && row.priority !== priority)) return false;
  const text = [row.what, row.where, row.repo, row.id].join("\n").toLowerCase();
  return words.every((word) => text.includes(word));
}

// ---- The groups ----

/** The findings of one path in one repo. */
export interface FindingGroup {
  readonly key: string;
  readonly repo: string;
  readonly path: string;
  readonly rows: readonly FindingRow[];
}

/** `where` without its line. */
const pathOf = (where: string): string => where.replace(/(.):\d+$/, "$1");

/** The groups, each where its first finding stands, with its findings in the order they came. */
function groupsOf(rows: readonly FindingRow[]): FindingGroup[] {
  const groups = new Map<string, FindingGroup & { readonly rows: FindingRow[] }>();
  for (const row of rows) {
    const path = pathOf(row.where);
    const key = JSON.stringify([row.repo, path]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { key, repo: row.repo, path, rows: [row] });
    else group.rows.push(row);
  }
  return [...groups.values()];
}

/** What the filters leave: every finding that matches, in the order of the page, and the groups of the first `limit` of them. */
export function findFindings(rows: readonly FindingRow[], filters: FindingFilters, limit: number): { readonly matching: readonly FindingRow[]; readonly shown: readonly FindingGroup[] } {
  const words = wordsOf(filters.search);
  const matching = groupsOf(rows.filter((row) => matches(row, filters, words))).flatMap((group) => group.rows);
  return { matching, shown: groupsOf(matching.slice(0, limit)) };
}
