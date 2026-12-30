import type { KlyroConfig } from "../config.js";
import { repoAccessForRepo } from "../codehost/registry.js";
import type { PushAccess, ReadAccess } from "../codehost/access.js";
import type { Runner } from "../exec.js";
import { mappedRepo } from "../linear/config.js";
import { type AcceptanceFault, acceptanceFault } from "../tickets/brief.js";
import { issueTexts, MAX_ISSUE_TITLE, MAX_PARENT_BODY, MAX_TICKET_BODY } from "./issue-text.js";
import type { DraftContent, DraftRevision } from "./model.js";
import type { CheckProblem, DraftNames } from "./problems.js";
import { checkSecrets } from "./secret-check.js";

export interface CheckDeps {
  readonly run: Runner;
  /** Klyro's state folder, where gitleaks gets its empty folder. */
  readonly stateDir: string;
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
  const secrets = await checkSecrets(content, deps.run, deps.stateDir);
  const { names } = secrets;
  const access = await checkAccess(content, names, deps);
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
    ...trackerLimit(revision, names, deps),
    ...secrets.errors,
  ];
  return { draft, number, hash, errors, warnings: [...warningsOf(content, names), ...access.warnings], notRun: [...access.notRun, ...secrets.notRun] };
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
  need(content.repositories.length === 0, "repositories", "add at least one repository to change");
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
  return content.tickets.flatMap((ticket, i) => {
    const among = (list: readonly string[]) => list.some((repo) => same(repo, ticket.repository));
    if (among(content.repositories)) return [];
    const message = among(content.references)
      ? "the track only reads this repository; move it from references to repositories, the ones to change, or correct the ticket"
      : "this is none of the draft's repositories to change; correct it or add it to them";
    return [{ rule: "repository", where: at(names, "tickets", i, "repository"), message }];
  });
}

interface AccessCheck {
  readonly errors: readonly CheckProblem[];
  readonly notRun: readonly CheckProblem[];
  readonly warnings: readonly CheckProblem[];
}

/** One repository the code host was asked about; `name` is undefined, and nothing was asked, when it may hold a secret. */
interface Asked<T> {
  readonly where: string;
  readonly name: string | undefined;
  readonly answer: T;
}

async function checkAccess(content: DraftContent, names: DraftNames, deps: CheckDeps): Promise<AccessCheck> {
  const { repositories, references } = content;
  if (names.noneShown) {
    const unasked = (where: string, kind: string) => accessEntry(where, `${kind} access was not checked, because the secret check did not clear the repositories' names; settle that first`);
    return { errors: [], notRun: [unasked("repositories", "push"), ...(references.length === 0 ? [] : [unasked("references", "read")])], warnings: [] };
  }
  const ask = <T>(list: "repositories" | "references", answerFor: (name: string) => Promise<T>, unknown: T): Promise<Array<Asked<T>>> =>
    Promise.all(
      content[list].map(async (repo, i) => {
        const name = names.shown(repo);
        return { where: `${list}[${i}]`, name, answer: name === undefined ? unknown : await answerFor(name).catch(() => unknown) };
      }),
    );
  const [pushed, read] = await Promise.all([
    ask<PushAccess>("repositories", async (name) => repoAccessForRepo(deps.providers, name).pushAccess(deps.run, name), "unknown"),
    ask("references", (name) => readAccessOf(name, deps), UNREAD),
  ]);
  const problems = [
    ...pushed.map((asked) => accessProblem(asked, PUSH)),
    ...read.map(({ answer, ...asked }) => accessProblem({ ...asked, answer: answer.access }, READ)),
  ];
  const hidden = read.filter(({ answer }) => answer.access === "yes" && answer.visibility !== "public");
  // Asked only now, so a draft without such a reference costs no more calls.
  const changed = hidden.length === 0 || repositories.length === 0 ? [] : (await ask("repositories", (name) => readAccessOf(name, deps), UNREAD)).map(({ answer }) => answer.visibility);
  return {
    errors: problems.flatMap((p) => p.errors),
    notRun: problems.flatMap((p) => p.notRun),
    warnings: hidden.flatMap(({ where, answer }) => privateReference(where, answer.visibility, changed)),
  };
}

const UNREAD: ReadAccess = { access: "unknown", visibility: "unknown" };
/** Who may read a repository, as its code host's CLI says. */
export const readAccessOf = async (name: string, { run, providers }: Pick<CheckDeps, "run" | "providers">): Promise<ReadAccess> => repoAccessForRepo(providers, name).readAccess(run, name);

/** What the messages about one kind of access say. */
interface AccessWords {
  readonly kind: string;
  /** What the owner may or may not do, before the repository's name. */
  readonly may: string;
  /** How to settle a missing access. */
  readonly fix: string;
}
const PUSH: AccessWords = { kind: "push", may: "push to", fix: "get push access, move it to references if the track only reads it, or take it out" };
const READ: AccessWords = { kind: "read", may: "read", fix: "get read access, or take it out" };

const accessEntry = (where: string, message: string): CheckProblem => ({ rule: "access", where, message });

function accessProblem({ where, name, answer }: Asked<PushAccess>, { kind, may, fix }: AccessWords): { errors: CheckProblem[]; notRun: CheckProblem[] } {
  const error = (message: string) => ({ errors: [accessEntry(where, message)], notRun: [] });
  const notRun = (message: string) => ({ errors: [], notRun: [accessEntry(where, message)] });
  if (name === undefined) return notRun(`${kind} access was not checked, because the name looks like it holds a secret`);
  if (answer === "unknown") return notRun(`the code host did not say whether you may ${may} ${name}; check your sign-in and the network, then ask again`);
  if (answer === "no") return error(`your sign-in may not ${may} ${name}; ${fix}`);
  if (answer === "not-found") return error(`${name} does not exist, or your sign-in cannot see it; correct the name or get access`);
  return { errors: [], notRun: [] };
}

/** The warning about a readable reference that is not known to be public, when a repository to change may be public. */
function privateReference(where: string, reference: ReadAccess["visibility"], changed: ReadonlyArray<ReadAccess["visibility"]>): CheckProblem[] {
  if (changed.every((visibility) => visibility === "private")) return [];
  const known = reference === "private" && changed.includes("public");
  const why = known
    ? "this repository is private, and a repository to change is public"
    : "the code host did not say whether everybody can see this repository, or one of the repositories to change";
  return [{ rule: "private-reference", where, message: `${why}; the published issues and pull requests could carry its name or its code, so read them for that, or take it out` }];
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

/** What the tracker takes, but for the limit of 100 tickets, which is the schema's. */
function trackerLimit(revision: DraftRevision, names: DraftNames, deps: CheckDeps): CheckProblem[] {
  return [...oneRepository(revision.content, deps.providers), ...tooLong(revision, names)];
}

/** Each title and body that would be too long for its issue, so that publishing never stops halfway on one. */
export function tooLong(revision: DraftRevision, names: DraftNames): CheckProblem[] {
  const over = (text: string, max: number, where: string, what: string): CheckProblem[] =>
    text.length <= max ? [] : [{ rule: "tracker-limit", where, message: `${what} would be ${text.length} characters long, and may be ${max}; hidden characters count as their escapes; shorten it` }];
  const { parent, tickets } = issueTexts(revision);
  return [
    ...over(parent.title, MAX_ISSUE_TITLE, "title", "the title of the parent issue"),
    ...over(parent.body, MAX_PARENT_BODY, "content", "the body of the parent issue"),
    ...tickets.flatMap(({ title, body }, i) => [
      ...over(title, MAX_ISSUE_TITLE, at(names, "tickets", i, "title"), "the title of the ticket's issue"),
      ...over(body, MAX_TICKET_BODY, names.place(`tickets[${i}]`, `tickets[${i}]`), "the body of the ticket's issue, with the requirements it covers,"),
    ]),
  ];
}

/** On a tracker with one repository, the draft changes that one. References do not count. */
export function oneRepository({ repositories }: DraftContent, providers: CheckDeps["providers"]): CheckProblem[] {
  const only = mappedRepo(providers);
  if (only === undefined || repositories.length === 0) return [];
  if (repositories.length === 1 && repositories.every((repo) => same(repo, only))) return [];
  return [{ rule: "tracker-limit", where: "repositories", message: "your tracker takes tickets for one repository; change only the one set in providers.linear.repo; others may be references" }];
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
