/**
 * What each session role, the blind pick and each helper agent does, in words for an owner new to Klyro, and
 * when to change its settings (SPEC "Roles"). Settings > Roles and `klyro role list` and `show` print it. The
 * `description` in an agent file is another text: a session picks its helpers by that one, and none reads this.
 *
 * It imports nothing, so the browser bundle can use it. test/role-help.test.ts checks it against the session
 * roles and the files in plugin/agents/, both ways: a role with no entry fails, and so does an entry for no role.
 */

/** The blind pick's name in this catalogue and in `klyro role`. It is no session role and has no prompt file. */
export const BLIND_PICK = "blind-pick";

/** What a helper agent's tools let it do. */
export type HelperAccess = "reads" | "runs-commands" | "edits-files";

/** The sentence for each access, the same for every helper that has it. */
export const ACCESS_TEXT: Readonly<Record<HelperAccess, string>> = {
  reads: "It can only read and search files.",
  "runs-commands": "It can read files and run commands. It is told to change nothing, but its tools do not prevent it.",
  "edits-files": "It can read files, run commands and edit files. It is told not to commit or push.",
};

interface RoleTexts {
  /** One plain sentence on what it does, at most 140 characters. */
  readonly does: string;
  /** Who starts it, and when. */
  readonly starts: string;
  /** Why it runs on the model it ships with, and when another one makes sense. The advice is the author's judgement. */
  readonly model: string;
  /** What a useful addition to its prompt is, or that it rarely needs one, or takes none. */
  readonly prompt: string;
  /** The exact text of one useful addition. */
  readonly example?: string;
  /** The worker only: what a worker for small tickets is, and when another model for it makes sense. */
  readonly small?: string;
}

/** A helper agent says what it may do by `access`, from its tools; every other entry in its own words, `may`. */
export type RoleHelp = RoleTexts & ({ readonly access: HelperAccess } | { readonly may: string });

export const ROLE_HELP: Readonly<Record<string, RoleHelp>> = {
  manager: {
    does: "Plans a group of related issues: it writes the instructions for each one and answers the workers who build them.",
    starts: "You start it, one for each group of issues you want Klyro to work through. It then waits, and carries on when something happens to one of those issues or its pull request.",
    may: "It may write instructions into issues, start helper agents, message workers and put questions in your Inbox. It never writes product code, never merges a pull request and never answers a question that is yours.",
    model:
      "It ships with no model of its own and uses the default of its runtime, the AI tool it runs on. Leaving it so is the usual advice. Every worker builds what it writes, so a stronger model makes sense when workers often build the wrong thing. A cheaper one may leave out details that a worker then has to ask about or guess.",
    prompt: "Useful for how you want work planned: what comes first, how large one change may be, or what you always want to be asked about.",
    example: "Plan fixes for bugs that users reported before new features. Ask me before you plan a change to the billing code.",
  },
  worker: {
    does: "Builds one issue from start to finish: the code, its tests and the pull request, and then what the reviews ask for.",
    starts: "Klyro starts one for each issue that is ready, while fewer workers run than your limit. You can also start one yourself. A manager starts one by hand only when you ask it to.",
    may: "It may edit files and run commands in its own copy of the repository, push its own branch and open a pull request. It never merges, never approves its own work and never changes the instructions it was given.",
    model:
      "It ships with no model of its own and uses the default of its runtime, the AI tool it runs on. Leaving it so is the usual advice. A stronger model makes sense when your code is hard to change safely. A cheaper one may do for simple changes, but may miss edge cases and need more rounds of review.",
    prompt: "Useful for habits you want in every repository. What holds for one repository belongs in that repository's own AGENTS.md file, which a worker reads before it builds.",
    example: "Prefer a small change over a broad clean-up. Write a comment only where the code cannot explain itself.",
    small: "A worker for small tickets builds an issue marked size: small, whose instructions already name every file and every edit; a cheaper model makes sense there, since little is left to decide.",
  },
  triage: {
    does: "Looks into the problems that Klyro's own sessions ran into, finds what caused each one and gets a fix started.",
    starts: "Klyro starts it at most once a day, and only when new entries wait in the friction log, the list where sessions note what went wrong. A problem you report yourself can start it sooner.",
    may: "It may read that log and the code, open issues or pull requests for fixes to Klyro, message a manager and put questions in your Inbox. It never merges, and it is told never to quote your code, logs or repository names in what it opens for Klyro.",
    model:
      "It ships with no model of its own and uses the manager's. Leaving it so is the usual advice. A stronger model makes sense when the causes it names turn out to be wrong. A cheaper one may stop at what went wrong and miss why.",
    prompt: "It rarely needs one: its instructions already say how to sort each problem and where each fix goes.",
  },
  "track-author": {
    does: "Will plan a new group of issues with you, as a draft you approve. No track author session can be started yet.",
    starts: "Nothing starts it yet. It is planned that you start one for each draft. What you set here waits until then.",
    may: "It is planned to read the repositories you name and to propose changes to the draft. It will never approve or publish one, start other sessions or merge.",
    model:
      "It ships with no model of its own and uses the default of its runtime, the AI tool it runs on, never the manager's. Leaving it so is the usual advice. A stronger model makes sense because every issue of the group builds on the plan. A cheaper one may leave gaps in it.",
    prompt: "Useful for how you want new work planned, such as how large one issue may be or what every plan must cover.",
    example: "Keep each issue small enough to review in one sitting. Say in every plan how the change can be undone.",
  },
  [BLIND_PICK]: {
    does: "Gives a second opinion on an important question in your Inbox, without seeing which answer was recommended.",
    starts: "Klyro asks it once, by itself, when a session such as a manager puts a question marked important in your Inbox.",
    may: "It sees the question, the evidence and the possible answers, and picks one. It has no tools, so it cannot read files, run commands or change anything. It never answers for you: you see its pick beside the recommended one.",
    model:
      "It ships with no model of its own and uses the default of its runtime, the AI tool it runs on. Leaving it so is the usual advice. A different or stronger model than the manager's makes sense when you want a more independent opinion. A cheaper one may weigh the evidence less carefully.",
    prompt: "It takes no additions. It gets only the question, the evidence and the possible answers, so that nothing sways its pick.",
  },
  "klyro-brief-reviewer": {
    does: "Reviews the instructions for one issue before a worker gets them, and lists what is missing, unclear or unsafe.",
    starts: "A manager starts it each time it has written or revised the instructions for an issue, before a worker may begin.",
    access: "reads",
    model:
      "It ships with Opus, because it has to notice what a text leaves out. Leaving it so is the usual advice. A stronger model makes sense when workers still build the wrong thing from instructions it passed. A cheaper one may miss real problems, which then reach the code.",
    prompt: "Useful for something your projects always need in the instructions. Add to what it checks, and take nothing away.",
    example: "Also report instructions for a change to a web page that do not say how it must work on a phone.",
  },
  "klyro-code-reviewer": {
    does: "Reviews the changes in one pull request for bugs, and checks that the tests prove what was asked for.",
    starts: "A worker starts it before it marks its pull request as ready, and starts a new one to double-check the problems the first one found.",
    access: "reads",
    model:
      "It ships with Opus, because finding a bug takes following the code through many files. Leaving it so is the usual advice. A stronger model makes sense when bugs still get past it. A cheaper one may miss real problems, or report ones that are not there.",
    prompt: "Useful for a kind of bug your projects have had before. Add to what it checks, and take nothing away.",
    example: "Also check that every change to the database structure can be undone, and report one that cannot.",
  },
  "klyro-editor": {
    does: "Makes the same simple edit across files it is given, such as renaming something everywhere it is used.",
    starts: "A session, such as a worker, starts it when many files need an edit that it can spell out in full.",
    access: "edits-files",
    model:
      "It ships with Sonnet, because each edit is spelled out for it and little is left to decide. Leaving it so is the usual advice. A stronger model makes sense when it skips edits or makes them in the wrong place. A cheaper one may do that more often.",
    prompt: "It rarely needs one: the session that starts it lists the files and the edits.",
  },
  "klyro-gatherer": {
    does: "Collects facts over several steps, such as paging through pull requests, and is told to change nothing.",
    starts: "A session, such as a manager, starts it when an answer takes many small reads from several places.",
    access: "runs-commands",
    model:
      "It ships with Sonnet, because it has to follow several steps but leaves the judgement to the session that started it. Leaving it so is the usual advice. A stronger model makes sense when it leaves out facts it was asked for. A cheaper one may lose track in a long search.",
    prompt: "It rarely needs one: the session that starts it says what to collect and how to report it.",
  },
  "klyro-lookup": {
    does: "Answers one simple question in a single pass, such as how many files use a name, and is told to change nothing.",
    starts: "A session, such as a worker, starts it for a search, a count or a list that needs no judgement but many small reads.",
    access: "runs-commands",
    model:
      "It ships with Haiku, the lightest model on the list, because it only searches, counts and lists. Leaving it so is the usual advice. A stronger model makes sense when its counts or lists turn out wrong. There is no cheaper one on Claude Code's list to change to.",
    prompt: "It rarely needs one: the session that starts it says what to look up and what shape the answer takes.",
  },
  "klyro-premise-checker": {
    does: "Checks whether what a manager wrote about the code is true, and names the lines that show it.",
    starts: "A manager starts it each time it has written or revised the instructions for an issue, with the list of statements to check.",
    access: "reads",
    model:
      "It ships with Opus, because a statement about code can look true and still be wrong. Leaving it so is the usual advice. A stronger model makes sense when workers still find wrong statements in their instructions. A cheaper one may miss real problems, and a worker then builds on a mistake.",
    prompt: "It rarely needs one: it gets a list of statements and compares each one with the code.",
  },
  "klyro-security-reviewer": {
    does: "Reviews the changes in one pull request for security problems, such as a leaked secret or a missing access check.",
    starts: "A worker starts it before it marks its pull request as ready, and starts a new one to double-check the problems the first one found.",
    access: "reads",
    model:
      "It ships with Opus, because a security problem often hides in how several files work together. Leaving it so is the usual advice. A stronger model makes sense for code that handles money, sign-in or personal data. A cheaper one may miss real problems, and those can reach your users.",
    prompt: "Useful for a risk that is special to your projects. Add to what it checks, and take nothing away.",
    example: "Also report every new page or API address that works without signing in.",
  },
};

/** A role's entry. A helper the catalogue does not know, such as one in a development copy of the plugin, has none. */
export function roleHelp(role: string): RoleHelp | undefined {
  return Object.hasOwn(ROLE_HELP, role) ? ROLE_HELP[role] : undefined;
}

/** One labelled part of a role's help. */
export interface RoleHelpPart {
  readonly label: string;
  readonly text: string;
  readonly example?: string;
}

/** The four parts the page and `klyro role show` print, in order. */
export function roleHelpParts(help: RoleHelp): readonly RoleHelpPart[] {
  return [
    { label: "Who starts it", text: help.starts },
    { label: "What it may do", text: "access" in help ? ACCESS_TEXT[help.access] : help.may },
    { label: "Model", text: help.model },
    { label: "Prompt additions", text: help.prompt, ...(help.example !== undefined ? { example: help.example } : {}) },
  ];
}
