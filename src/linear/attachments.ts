import { type ChangeRefusal, ChangeRefusedError } from "../codehost/codehost.js";
import type { PullLink, TicketLinks } from "../github/codehost.js";
import { attachedPullNumber } from "../github/refs.js";
import { parseChangeRef, sameChange, type TicketRef, ticketRepo, ticketShortId, ticketUrl } from "../refs.js";
import { linearQuery, readPages } from "./client.js";
import { linearClosings } from "./closing.js";
import type { Mapping } from "./config.js";
import { operations } from "./operations.js";

/** The GitHub pull requests Linear's integration attached to the mapped team's issues, and which of them close one. */
export class LinearAttachments implements TicketLinks {
  constructor(
    private readonly mapping: Mapping,
    private readonly key: string,
    private readonly request = fetch,
  ) {}

  async attached(ticket: TicketRef): Promise<PullLink[]> {
    const { mapping, key, request } = this;
    const id = ticketShortId(ticket);
    const inRepo = ticketRepo(ticket).toLowerCase() === mapping.repo.toLowerCase();
    const inTeam = id.startsWith(`${mapping.prefix}-`) && ticketUrl(ticket) === `https://linear.app/${mapping.workspace}/issue/${id}`;
    if (ticket.provider !== "linear" || !inRepo || !inTeam) {
      throw new Error(`${id} is not a ticket of the team and repo in providers.linear`);
    }
    const links = await readPages(async (after) => {
      const { issue, viewer } = await linearQuery(key, operations.attachments, { id, after }, request);
      if (viewer.organization.urlKey !== mapping.workspace || issue.team.id !== mapping.team || issue.identifier !== id) {
        throw new Error(`Linear answered for another workspace, team or issue than ${id}; check providers.linear, or set a key of that workspace with \`klyro linear key set\``);
      }
      return issue.attachments;
    });
    const pulls = new Map<number, PullLink>();
    for (const { url, sourceType } of links) {
      if (sourceType !== "github") continue;
      const number = attachedPullNumber(url, mapping.repo);
      if (number !== undefined && !pulls.has(number)) pulls.set(number, { number, url });
    }
    return [...pulls.values()];
  }

  /** The title and body say whether a pull request closes the ticket. A closed or merged one is not checked further, so an old one never blocks. */
  async closes(ticket: TicketRef, { number, url }: PullLink, pull: Parameters<TicketLinks["closes"]>[2]): Promise<boolean> {
    const id = ticketShortId(ticket);
    const closes = new Set([...linearClosings(pull.title, ticket), ...linearClosings(pull.body, ticket)]);
    if (!closes.has(id)) return false;
    const mapped = sameChange(pull.ref, parseChangeRef(`${ticketRepo(ticket)}#${number}`));
    if (pull.state !== "open") return mapped;
    const refuse = (code: ChangeRefusal, reason: string) => new ChangeRefusedError(pull.ref, pull.headSha, code, reason);
    if (!mapped) throw refuse("other-repo", `is not in ${ticketRepo(ticket)}, the repo mapped for ${id}; check providers.linear.repo`);
    if (pull.closesGitHubIssue) throw refuse("github-issue", `closes ${id} and also a GitHub issue; a PR closes only its own ticket, so take the GitHub closing line out of its body`);
    const other = [...closes].find((c) => c !== id);
    if (other !== undefined) throw refuse("other-ticket", `closes ${id} and also ${other}; a PR closes only its own ticket, so reword its title and body to close one`);
    if (!(await this.onlyTicket(ticket, url))) {
      throw refuse("not-alone", `closes ${id} but Linear does not link it to ${id} alone; unlink it from every other Linear issue, and keep other issue ids out of its branch name, title and body`);
    }
    return true;
  }

  /** Whether the pull request at `url` is attached to this ticket and no other. */
  private async onlyTicket(ticket: TicketRef, url: string): Promise<boolean> {
    const { attachmentsForURL: links } = await linearQuery(this.key, operations.attachmentIssues, { url }, this.request);
    const only = links.nodes[0]?.issue;
    return !links.pageInfo.hasNextPage && links.nodes.length === 1 && only?.identifier === ticketShortId(ticket) && only.team.id === this.mapping.team;
  }
}
