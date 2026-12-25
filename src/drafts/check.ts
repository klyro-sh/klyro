import type { KlyroConfig } from "../config.js";
import { repoAccessForRepo } from "../codehost/registry.js";
import type { PushAccess } from "../codehost/access.js";
import type { Runner } from "../exec.js";
import { mappedRepo } from "../linear/config.js";
import { type AcceptanceFault, acceptanceFault } from "../tickets/brief.js";
import type { DraftContent, DraftRevision } from "./model.js";
import type { CheckProblem, DraftNames } from "./problems.js";
import { checkSecrets } from "./secret-check.js";

export interface CheckDeps {
  readonly run: Runner;
  /** `providers` of the config: the tracker the draft is for and the code host of each repository. */
  readonly providers: KlyroConfig["providers"];
}

/** What the plain-code check says of one revision. It counts for the revision with this hash only. */
export interface CheckResult {
  readonly draft: string;
  readonly number: number;
  readonly hash: string;
  /** What must change before a review. */
  readonly errors: readonly CheckProblem[];
  /** What the author should look at; it blocks nothing. */
  readonly warnings: readonly CheckProblem[];
  /** The checks that could not run. They block a review as an error does. */
  readonly notRun: readonly CheckProblem[];
}

/** Whether the revision may go to review: nothing wrong, and nothing left unchecked. */
export function passed(result: CheckResult): boolean {
  return result.errors.length === 0 && result.notRun.length === 0;
}

/**
 * Checks one revision in plain code, with no model call (SPEC "The checks
 * before a review"). Every rule runs, in a fixed order, so the same revision
 * gives the same lists. No message repeats a text of the draft.
 */
export async function checkRevision(revision: DraftRevision, deps: CheckDeps): Promise<CheckResult> {
  const { content, draft, number, hash } = revision;
  // First, because it says which ids and names the other rules may show.
  const secrets = await checkSecrets(content, deps.run);
  const { names } = secrets;
  const access = await accessProblems(content, names, deps);
  const repeated = repeatedIds(content, names);
  const errors = [
    ...missing(content, names),
    ...repeated.problems,
    ...unknownIds(content, names),
    // With two tickets of one id, the graph is not clear.
    ...(repeated.tickets ? [] : cycles(content, names)),
    ...foreignRepositories(content, names),
    ...access.errors,
    ...uncheckable(content, names),
    ...uncovered(content, names),
    ...content.openQuestions.flatMap((q, i) => (q.blocking ? [{ rule: "open-question", where: `openQuestions[${i}]`, message: "this question blocks the plan; answer it, or mark it as not blocking" }] : [])),
    ...trackerLimit(content, deps),
    ...secrets.errors,
  ];
  return { draft, number, hash, errors, warnings: warningsOf(content, names), notRun: [...access.notRun, ...secrets.notRun] };
}

const isBlank = (text: string): boolean => text.trim() === "";
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The place of a field of ticket or requirement `i`. */
const at = (names: DraftNames, list: "tickets" | "requirements", i: number, field: string): string => names.place(`${list}[${i}].${field}`, `${list}[${i}]`);

function missing(content: DraftContent, names: DraftNames): CheckProblem[] {
  const problems: CheckProblem[] = [];
  const need = (absent: boolean, where: string, message: string) => {
    if (absent) problems.push({ rule: "required", where, message });
  };
  need(isBlank(content.title), "title", "the draft needs a title");
  need(isBlank(content.objective), "objective", "say what the track is to achieve");
  need(content.requirements.length === 0, "requirements", "add at least one requirement");
  content.requirements.forEach((requirement, i) => need(isBlank(requirement.text), at(names, "requirements", i, "text"), "write what the requirement is"));
  need(content.repositories.length === 0, "repositories", "add at least one repository");
  need(content.tickets.length === 0, "tickets", "add at least one ticket");
  content.tickets.forEach((ticket, i) => {
    need(isBlank(ticket.title), at(names, "tickets", i, "title"), "the ticket needs a title");
    need(isBlank(ticket.problem), at(names, "tickets", i, "problem"), "say what problem the ticket solves");
    need(isBlank(ticket.outcome), at(names, "tickets", i, "outcome"), "say what is true once the ticket is done");
    need(ticket.acceptance.length === 0, at(names, "tickets", i, "acceptance"), "add at least one acceptance item");
  });
  return problems;
}

function repeatedIds(content: DraftContent, names: DraftNames): { problems: CheckProblem[]; tickets: boolean } {
  const repeats = (list: "tickets" | "requirements") => {
    const first = new Map<string, number>();
    return content[list].flatMap(({ id }, i): CheckProblem[] => {
      const earlier = first.get(id);
      if (earlier === undefined) {
        first.set(id, i);
        return [];
      }
      return [{ rule: "unique-id", where: at(names, list, i, "id"), message: `${list}[${earlier}] has this id already; give this one another` }];
    });
  };
  const tickets = repeats("tickets");
  return { problems: [...repeats("requirements"), ...tickets], tickets: tickets.length > 0 };
}

function unknownIds(content: DraftContent, names: DraftNames): CheckProblem[] {
  const tickets = new Set(content.tickets.map((t) => t.id));
  const requirements = new Set(content.requirements.map((r) => r.id));
  return content.tickets.flatMap((ticket, i) => {
    const unknown = (field: "covers" | "dependsOn", known: ReadonlySet<string>, kind: string) =>
      ticket[field].flatMap((id, j): CheckProblem[] => {
        if (known.has(id)) return [];
        const shown = names.shown(id);
        return [{ rule: "unknown-id", where: at(names, "tickets", i, `${field}[${j}]`), message: `no ${kind} of the draft has ${shown === undefined ? "this id" : `the id ${shown}`}; correct it or take it out` }];
      });
    return [...unknown("covers", requirements, "requirement"), ...unknown("dependsOn", tickets, "ticket")];
  });
}

/** One error for each group of tickets that all depend on each other, with one shortest cycle through its first ticket. */
function cycles(content: DraftContent, names: DraftNames): CheckProblem[] {
  const index = new Map(content.tickets.map((ticket, i) => [ticket.id, i]));
  const edges = content.tickets.map((ticket) => [...new Set(ticket.dependsOn.flatMap((id) => index.get(id) ?? []))]);
  const reached = edges.map((_, i) => reachedFrom(edges, i));
  const grouped = new Set<number>();
  return content.tickets.flatMap((_, i): CheckProblem[] => {
    const from = reached[i];
    if (grouped.has(i) || from === undefined || !from.has(i)) return [];
    for (const j of from.keys()) if (reached[j]?.has(i) === true) grouped.add(j);
    const path = [i];
    for (let step = from.get(i); step !== undefined && step !== i; step = from.get(step)) path.unshift(step);
    const shown = [i, ...path].map((j) => names.shown(content.tickets[j]?.id ?? "") ?? `tickets[${j}]`);
    return [{ rule: "cycle", where: names.place(`tickets[${i}]`, `tickets[${i}]`), message: `these tickets wait for each other: ${shown.join(" -> ")}; take out one of the dependencies` }];
  });
}

/** Every ticket that `start` depends on, directly or through others, with the ticket it was first reached from. Breadth first, each ticket once. */
function reachedFrom(edges: ReadonlyArray<readonly number[]>, start: number): Map<number, number> {
  const from = new Map<number, number>();
  const queue = [start];
  for (const current of queue) {
    for (const next of edges[current] ?? []) {
      if (from.has(next)) continue;
      from.set(next, current);
      if (next !== start) queue.push(next);
    }
  }
  return from;
}

function foreignRepositories(content: DraftContent, names: DraftNames): CheckProblem[] {
  return content.tickets.flatMap((ticket, i) =>
    content.repositories.some((repo) => same(repo, ticket.repository))
      ? []
      : [{ rule: "repository", where: at(names, "tickets", i, "repository"), message: "this is none of the draft's repositories; correct it or add it to them" }],
  );
}

async function accessProblems(content: DraftContent, names: DraftNames, { run, providers }: CheckDeps): Promise<{ errors: CheckProblem[]; notRun: CheckProblem[] }> {
  const entry = (where: string, message: string): CheckProblem => ({ rule: "access", where, message });
  if (names.noneShown) {
    return { errors: [], notRun: [entry("repositories", "push access was not checked, because the secret check did not clear the repositories' names; settle that first")] };
  }
  const answers = await Promise.all(
    content.repositories.map(async (repo, i): Promise<{ where: string; name: string | undefined; access: PushAccess }> => {
      const name = names.shown(repo);
      const access = name === undefined ? "unknown" : await pushAccessOf(name, { run, providers });
      return { where: `repositories[${i}]`, name, access };
    }),
  );
  const errors: CheckProblem[] = [];
  const notRun: CheckProblem[] = [];
  for (const { where, name, access } of answers) {
    if (name === undefined) notRun.push(entry(where, "push access was not checked, because the name looks like it holds a secret"));
    else if (access === "unknown") notRun.push(entry(where, `the code host did not say whether you may push to ${name}; check your sign-in and the network, then ask again`));
    else if (access === "no") errors.push(entry(where, `your sign-in may not push to ${name}; get push access, or take it out`));
    else if (access === "not-found") errors.push(entry(where, `${name} does not exist, or your sign-in cannot see it; correct the name or get access`));
  }
  return { errors, notRun };
}

/** The code host's answer; `unknown` also when asking it fails. */
async function pushAccessOf(repo: string, { run, providers }: CheckDeps): Promise<PushAccess> {
  try {
    return await repoAccessForRepo(providers, repo).pushAccess(run, repo);
  } catch {
    return "unknown";
  }
}

const FAULTS: Readonly<Record<AcceptanceFault, string>> = {
  "too-short": "this is too short to check; say what is run and what it must see",
  vague: "no test can check this; name the command, input or measure and the result it must show",
};

function uncheckable(content: DraftContent, names: DraftNames): CheckProblem[] {
  return content.tickets.flatMap((ticket, i) =>
    ticket.acceptance.flatMap((item, j) => {
      const fault = acceptanceFault(item);
      return fault === undefined ? [] : [{ rule: "acceptance", where: at(names, "tickets", i, `acceptance[${j}]`), message: FAULTS[fault] }];
    }),
  );
}

function uncovered(content: DraftContent, names: DraftNames): CheckProblem[] {
  const requirements = new Set(content.requirements.map((r) => r.id));
  const covered = new Set(content.tickets.flatMap((t) => t.covers));
  return [
    ...content.requirements.flatMap(({ id }, i) =>
      covered.has(id) ? [] : [{ rule: "coverage", where: names.place(`requirements[${i}]`, `requirements[${i}]`), message: "no ticket covers this requirement; add it to a ticket's covers, or take it out" }],
    ),
    ...content.tickets.flatMap((ticket, i) =>
      ticket.covers.some((id) => requirements.has(id)) ? [] : [{ rule: "coverage", where: at(names, "tickets", i, "covers"), message: "the ticket covers no requirement; name one, or take the ticket out" }],
    ),
  ];
}

/** On a tracker with one repository, the draft names that one. The other limit, 100 tickets, is the schema's. */
function trackerLimit({ repositories }: DraftContent, { providers }: CheckDeps): CheckProblem[] {
  const only = mappedRepo(providers);
  if (only === undefined || repositories.length === 0) return [];
  if (repositories.length === 1 && repositories.every((repo) => same(repo, only))) return [];
  return [{ rule: "tracker-limit", where: "repositories", message: "your tracker takes tickets for one repository; name only the one set in providers.linear.repo" }];
}

function warningsOf(content: DraftContent, names: DraftNames): CheckProblem[] {
  const empty = (yes: boolean, where: string, message: string): CheckProblem[] => (yes ? [{ rule: "empty", where, message }] : []);
  return [
    ...empty(isBlank(content.background), "background", "the draft gives no background"),
    ...empty(isBlank(content.approach), "approach", "the draft names no approach"),
    ...empty(content.nonGoals.every(isBlank), "nonGoals", "the draft says nothing about what it leaves out"),
    ...empty(content.risks.every(({ risk }) => isBlank(risk)), "risks", "the draft names no risk"),
    ...content.tickets.flatMap((ticket, i) => empty(ticket.outOfScope.every(isBlank), at(names, "tickets", i, "outOfScope"), "the ticket says nothing about what is out of its scope")),
    ...content.repositories.flatMap((repo, i) =>
      content.tickets.some((ticket) => same(ticket.repository, repo)) ? [] : [{ rule: "unused-repository", where: `repositories[${i}]`, message: "no ticket is for this repository; add one, or take it out" }],
    ),
    ...content.tickets.flatMap((ticket, i) =>
      (["covers", "dependsOn"] as const).flatMap((field) =>
        ticket[field].flatMap((id, j) => (ticket[field].indexOf(id) === j ? [] : [{ rule: "repeated-id", where: at(names, "tickets", i, `${field}[${j}]`), message: "the list names this id already; take one out" }])),
      ),
    ),
  ];
}
