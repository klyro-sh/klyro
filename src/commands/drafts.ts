import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { type ContextDeps, draftsService } from "../context.js";
import { confirm } from "../confirm.js";
import type { DraftPublishing } from "../drafts/model.js";
import { type OpenedIssue, PublishStoppedError } from "../drafts/publish.js";
import { publishSteps } from "../drafts/publish-steps.js";
import { audienceLines, issueText, openAudienceLines, planLines } from "../drafts/publish-text.js";
import type { DraftsService, DraftView } from "../drafts/service.js";
import { editLines, settledText } from "../drafts/section-edits.js";
import { DraftError } from "../drafts/store.js";
import { approvalSummary, notInReviewReport } from "../drafts/summary.js";
import type { TerminalInput } from "../no-echo.js";
import { DRAFT_OWNER_ONLY, refuseInSession } from "../owner-only.js";
import { parseTicketRef } from "../refs.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { commandText, othersLines, safeText } from "../text.js";
import { errLine, type ErrIo } from "./io.js";
import { startManagerLines } from "./sessions.js";

export interface DraftIo extends ErrIo {
  /** Standard input while it is a terminal, to ask the owner on. */
  readonly terminal: () => TerminalInput | undefined;
  /** The command changed nothing and starts nothing, so it leaves no line in the activity log. */
  readonly nothingDone: () => void;
}

interface PublishFlags {
  readonly parentRepo?: string;
  readonly dryRun?: boolean;
  readonly yes?: boolean;
}

/** `klyro draft`: what the owner does with the draft of a track, in a terminal. */
export function registerDraftCommands(program: Command, deps: ContextDeps, io: DraftIo): void {
  const print = (lines: readonly string[]): void => io.out(`${lines.join("\n")}\n`);
  const group = program.command("draft").description("The drafts of tracks that do not exist yet; no command makes one yet");
  group
    .command("approve")
    .argument("<draft>")
    .description("Print what waits for your approval, and the address of the page where you sign it; it signs nothing itself")
    .action(async (id: string) => {
      refuseInSession(deps.env, DRAFT_OWNER_ONLY);
      const drafts = draftsService(deps);
      const view = await drafts.view(id);
      const { state, revision, approval } = view;
      if (state === "published" || state === "abandoned") throw new Refusal(`draft ${id} is ${state}, so there is nothing to approve`);
      if (state === "approved" && approval?.counts === true) return print([`Revision ${revision.number} of draft ${id} is approved, and there is nothing to sign.`]);
      const checks = await drafts.checks(id);
      if (checks.hash !== revision.hash) throw new Refusal(`draft ${id} changed while Klyro checked it; run the command again`);
      if (state === "draft") {
        print(notInReviewReport(view, checks));
        return io.fail();
      }
      const { config } = await loadConfig(deps.paths.configFile);
      print(approvalSummary(view, checks, `http://localhost:${config.inbox.port}/studio?draft=${id}&step=approve`));
    });
  group
    .command("return")
    .argument("<draft>")
    .description("Send a draft in review back to its author, with a reason")
    .requiredOption("--reason <text>", "what has to change")
    .action(async (id: string, options: { reason: string }) => {
      refuseInSession(deps.env, DRAFT_OWNER_ONLY);
      const revision = await draftsService(deps).sendBackNewest(id, options.reason);
      io.out(`Sent draft ${id}, revision ${revision}, back.\n`);
    });
  group
    .command("publish")
    .argument("<draft>")
    .description("Publish an approved draft as a track, or go on where an earlier run stopped; asks first when others can read the issues")
    .option("--parent-repo <owner/repo>", "where the parent issue goes: one of the repositories the draft changes (default: the first)")
    .option("--dry-run", "print everything a run would send; send nothing")
    .option("--yes", "publish without the question about who can read the issues; starts no manager")
    .action(async (id: string, options: PublishFlags) => {
      refuseInSession(deps.env, DRAFT_OWNER_ONLY);
      if (options.dryRun === true && options.yes === true) throw new InvalidRequest("--dry-run sends nothing, so it takes no --yes; use one of them");
      const drafts = draftsService(deps);
      if (options.dryRun === true) return print(await dryRun(drafts, id, options));
      await new Publishing(deps, io, drafts, id, options).run();
    });
  group
    .command("changes")
    .description("List the edits of approved sections made with your login that you have not settled yet")
    .action(async () => {
      refuseInSession(deps.env, DRAFT_OWNER_ONLY);
      const { edits, problems } = await draftsService(deps).openEdits();
      if (edits.length > 0 || problems.length === 0) print(editLines(edits));
      if (problems.length === 0) return;
      for (const { draft, problem } of problems) errLine(io)(`The edits of draft ${draft} cannot be read: ${safeText(problem)}`);
      io.fail();
    });
  group
    .command("settle")
    .argument("<draft>")
    .argument("<number>", "the number `klyro draft changes` prints")
    .description("Settle one of those edits, once it was yours or you dealt with it; it approves nothing")
    .action(async (id: string, number: string) => {
      refuseInSession(deps.env, DRAFT_OWNER_ONLY);
      if (!CHANGE_NUMBER.test(number)) throw new InvalidRequest("use `klyro draft settle <draft> <number>`, with a number as `klyro draft changes` prints it");
      print([settledText(await draftsService(deps).settleEdit(id, Number(number)))]);
    });
}

/** The number of a recorded edit, as it is typed. */
const CHANGE_NUMBER = /^[1-9]\d{0,8}$/;

/** Where the parent goes, for the calls that take it. */
const parentOf = ({ parentRepo }: PublishFlags): { readonly parentRepo?: string } => (parentRepo === undefined ? {} : { parentRepo });

async function dryRun(drafts: DraftsService, id: string, options: PublishFlags): Promise<string[]> {
  const { plan, audience } = await drafts.publishPreview(id, parentOf(options));
  return planLines(plan, audience);
}

/** One `klyro draft publish` that is no dry run. */
class Publishing {
  private readonly print = (line: string): void => this.io.out(`${line}\n`);
  private readonly tell: (line: string) => void;

  constructor(
    private readonly deps: ContextDeps,
    private readonly io: DraftIo,
    private readonly drafts: DraftsService,
    private readonly id: string,
    private readonly options: PublishFlags,
  ) {
    this.tell = errLine(io);
  }

  async run(): Promise<void> {
    const { drafts, id } = this;
    const view = await drafts.view(id);
    if (view.state === "published") {
      this.io.nothingDone();
      // It gives the record alone: no check, no call.
      const track = trackOf(await drafts.publish(id));
      this.print(`Draft ${id} is published already, as the track ${issueText(track)}`);
      return this.printManagerLine(track);
    }
    // The run itself refuses an abandoned draft, and names an issue that may exist.
    if (view.state !== "abandoned") {
      refuseUnapproved(view);
      await this.askAboutReaders(view);
    }
    const record = await this.publish(view);
    if (record === undefined) return;
    const track = trackOf(record);
    this.print(`Draft ${id} is published as the track ${issueText(track)}`);
    await this.offerManager(track);
  }

  /** Says where the issues go, and asks when somebody else can read them, or may. Any answer but yes ends the command. */
  private async askAboutReaders(view: DraftView): Promise<void> {
    const audience = await this.drafts.publishAudience(this.id, parentOf(this.options));
    if (audience.hash !== view.revision.hash) throw new Refusal(`draft ${this.id} changed while Klyro read it; run the command again`);
    const open = openAudienceLines(audience);
    if (open === undefined) return audienceLines(audience).forEach(this.print);
    // Beside the question, so that an output sent to a file hides none of it.
    open.forEach(this.tell);
    if (this.options.yes === true) return;
    const terminal = this.io.terminal();
    if (terminal === undefined) throw new InvalidRequest("Klyro asks about that in a terminal. Run it with --yes to publish these issues without the question; nothing was sent.");
    if ((await confirm(terminal, this.io.err, "Publish these issues? [y/N] ")) !== true) throw new Refusal("Nothing was sent.");
  }

  /** The finished record, or undefined after a refusal or a stop, which it has printed. */
  private async publish({ revision: { hash, content } }: DraftView): Promise<DraftPublishing | undefined> {
    let names: string[] | undefined;
    try {
      return await this.drafts.publish(this.id, {
        ...parentOf(this.options),
        hash,
        onStep: ({ name }, issue) => {
          names ??= publishSteps(content).map((step) => step.name);
          this.print(`Step ${names.indexOf(name) + 1} of ${names.length}, ${name}${issue === undefined ? "" : `: ${issueText(issue)}`}`);
        },
      });
    } catch (error) {
      // Also for an error that goes on: a run that did not finish leaves its line.
      this.io.fail();
      if (!(error instanceof DraftError)) throw error;
      othersLines(error.message).forEach(this.tell);
      if (error instanceof PublishStoppedError && !(await this.isAbandoned())) this.tell(`Go on with: ${this.again()}`);
      return undefined;
    }
  }

  private async isAbandoned(): Promise<boolean> {
    return this.drafts.view(this.id).then(({ state }) => state === "abandoned", () => false);
  }

  private again(): string {
    const { parentRepo, yes } = this.options;
    return commandText(["klyro", "draft", "publish", this.id, ...(parentRepo === undefined ? [] : ["--parent-repo", parentRepo]), ...(yes === true ? ["--yes"] : [])]);
  }

  /** Starts the track's manager only on a yes typed here. */
  private async offerManager(track: OpenedIssue): Promise<void> {
    const terminal = this.options.yes === true ? undefined : this.io.terminal();
    if (terminal === undefined || (await confirm(terminal, this.io.err, "Start its manager? [y/N] ")) !== true) return this.printManagerLine(track);
    try {
      (await startManagerLines(this.deps, parseTicketRef(track.key))).forEach(this.print);
    } catch (error) {
      this.io.fail();
      this.tell(`The track ${safeText(track.key)} is published, but its manager did not start: ${safeText(error instanceof Error ? error.message : String(error))}`);
      this.printManagerLine(track);
    }
  }

  private printManagerLine({ key }: OpenedIssue): void {
    this.print(`Start its manager with: ${commandText(["klyro", "session", "start", "manager", key])}`);
  }
}

/** Refuses a draft that no approval of its newest revision covers. */
function refuseUnapproved({ id, state, approval }: DraftView): void {
  if (state !== "approved") throw new Refusal(`draft ${id} is in the state ${state}, and only an approved draft can be published`);
  if (approval?.counts !== true) throw new Refusal(`draft ${id} cannot be published: ${approval?.why ?? "it has no approval"}`);
}

/** The parent issue of a published draft. */
function trackOf({ steps }: DraftPublishing): OpenedIssue {
  const issue = steps.find(({ name }) => name === "parent")?.issue;
  if (issue === undefined) throw new Error("the record of publishing names no parent issue");
  return issue;
}
