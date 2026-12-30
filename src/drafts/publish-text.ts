import { OTHERS_MARK, safeText } from "../text.js";
import type { AudienceRepository, OpenedIssue, PublishAudience, PublishPlan } from "./publish.js";
import { count, orNone, part, quoted } from "./summary.js";

/**
 * What `klyro draft publish` prints of a draft (SPEC "Publishing a draft"). A
 * line with no mark is Klyro's own, and holds only step names, references and
 * links; a repository's name, a title and a body stand on marked lines.
 */

const READERS: Readonly<Record<AudienceRepository["visibility"], string>> = {
  public: "public: everybody can read it",
  private: "private",
  unknown: "Klyro could not find out who can read it",
  unasked: "Klyro did not look who can read it: only a draft in review or approved has passed its checks",
};

const repositoryLines = (repositories: readonly AudienceRepository[]): string[] => repositories.flatMap(({ name, visibility }) => [...quoted(name), READERS[visibility]]);

/** Where the issues that are still to open go. */
export function audienceLines(audience: PublishAudience): string[] {
  if (audience.to === "nowhere") return ["Every issue is open already."];
  if (audience.to === "team") return [`The issues go to the team ${safeText(audience.prefix)} of your tracker.`];
  return ["The issues go to:", ...repositoryLines(audience.repositories)];
}

/** What the owner must know before a yes; undefined when every issue goes to a private repository or a team. */
export function openAudienceLines(audience: PublishAudience): string[] | undefined {
  if (audience.to !== "repositories") return undefined;
  const open = audience.repositories.filter(({ visibility }) => visibility !== "private");
  if (open.length === 0) return undefined;
  const parent = open.filter((repository) => repository.parent);
  return [
    "Issues go to repositories that others can read, or may be able to:",
    ...repositoryLines(open),
    ...(parent.length === 0
      ? []
      : [
          "The parent issue goes to this one of them:",
          ...parent.flatMap(({ name }) => quoted(name)),
          "It holds the approach, the risks and the names of the repositories only read. --parent-repo can put it in another repository that the draft changes.",
        ]),
  ];
}

/** A step's issue as its reference and link. */
export const issueText = ({ key, url }: OpenedIssue): string => safeText(`${key} ${url}`);

/** What a run would send, the whole of it. */
export function planLines(plan: PublishPlan, audience: PublishAudience): string[] {
  const { draft, state, revision, issues, links, steps } = plan;
  const byName = new Map(steps.map((step) => [step.name, step]));
  const doneText = (name: string): string => {
    const step = byName.get(name);
    if (step?.done !== true) return "";
    return `, done${step.issue === undefined ? "" : `: ${issueText(step.issue)}`}`;
  };
  const titles = issues.filter(({ titleTooLong }) => titleTooLong).length;
  const bodies = issues.filter(({ bodyTooLong }) => bodyTooLong).length;
  return [
    `Draft ${draft}, revision ${revision.number}, hash ${revision.hash}`,
    `State: ${state}`,
    ...part("Where the issues go", audienceLines(audience)),
    ...issues.flatMap(({ step, repository, title, body, titleTooLong, bodyTooLong }) => [
      ...part(`Issue of the step "${step}"${doneText(step)}`, ["Repository", ...quoted(repository)]),
      titleTooLong ? "Title, over its limit" : "Title",
      ...quoted(title),
      bodyTooLong ? "Body, over its limit" : "Body",
      ...quoted(body),
    ]),
    ...part('Links ("child": under the parent; "blocked": waits for the other)', orNone(links.map(({ name }) => `${name}${doneText(name)}`))),
    ...part("Steps left", orNone(steps.filter(({ done }) => !done).map(({ name }) => name))),
    "",
    `${count(titles, "title", "titles")} and ${count(bodies, "body", "bodies")} over the limit.${titles + bodies > 0 ? " A run refuses that." : ""}`,
    `This was a dry run: nothing was sent. A line that starts with "${OTHERS_MARK.trim()}" is the draft's text.`,
  ];
}
