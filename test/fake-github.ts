/**
 * An in-memory GitHub that answers the GraphQL queries and label REST calls
 * Klyro makes, so tests exercise the real Octokit client end to end.
 */

export interface FakeIssue {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  /** Oldest first. */
  comments: FakeComment[];
  state: "OPEN" | "CLOSED";
  labels: string[];
  /** Sub-issues, in order, as `owner/repo#n`. */
  subIssues: string[];
  /** Blockers as `owner/repo#n`. */
  blockedBy: string[];
  /** Blockers GitHub counts but does not list, like ones in a repo the token cannot see. */
  hiddenBlockers: number;
  author: string;
  /** Who last edited the body; null until someone does. Klyro's own writes edit it as the viewer. */
  lastEditedBy: string | null;
  /** Each body with its editor, oldest first; null for one GitHub does not give. A test that sets `body` itself adds none; `editBody` does. */
  edits: Array<{ body: string | null; by: string }>;
  /** ISO time GitHub gives as `created_at`. */
  createdAt: string;
  /** ISO time GitHub gives as `updated_at`; the issue list's `since` filters on it. */
  updatedAt: string;
}

/** An issue comment as the fake keeps it; tests may edit its body in place. */
export interface FakeComment {
  /** The database id GitHub gives it. */
  id: number;
  author: string;
  url: string;
  body: string;
  /** Who last edited the body, when someone did. */
  editedBy?: string;
  /** `User` when missing. */
  type?: "User" | "Bot";
  /** When it was posted; the fake's `now` when missing. */
  at?: string;
  /** Its last editor's type and the time of the edit, for the findings read (`KlyroFindingThreads`). */
  editedByType?: "User" | "Bot";
  editedAt?: string;
  /** Its author's account is deleted, for the comments reads (`KlyroChangeComments`, `KlyroIssueConversation`). */
  authorGone?: boolean;
  /** GitHub hides it, for the same reads. */
  hidden?: boolean;
}

/** A pull request as the fake keeps it; `closes` lists the tickets it closes on merge. */
export interface FakePull {
  owner: string;
  repo: string;
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  author: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  /** Null when GitHub names none. */
  defaultBranch: string | null;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string;
  reviewDecision: string | null;
  /** Rollup state of the head commit; null when no checks reported. */
  checks: string | null;
  /** The rollup's contexts as GraphQL nodes; unset sends none, which reads as more than were read. */
  rollupContexts?: Array<Record<string, unknown>>;
  /** The head's checks as the checks read (`KlyroChangeChecks`) lists them; none when missing. */
  headChecks?: Array<Record<string, unknown>>;
  /** GitHub's count of them; the fixtures' length when missing. */
  headChecksTotal?: number;
  /** Each reviewer's newest verdict, with the commit it was given on; a null `by` is a deleted account. */
  reviews: Array<{ state: string; oid: string; by?: string | null; type?: "User" | "Bot"; writer?: boolean; id?: string; at?: string }>;
  /** Review threads, by id: who started each, and whether it is resolved. Resolving one and replying in it change it here. */
  threads?: FakeThread[];
  closes: string[];
  /** GitHub's answer to which issues it closes (`KlyroClosedIssues`), in place of the one made of `closes`; null leaves the list out. */
  closedIssues?: { totalCount: number; nodes: Array<Record<string, unknown> | null> } | null;
  title: string;
  body: string;
  /**
   * "pass": the head always carries success klyro/security, klyro/review and
   * klyro/proof statuses set by the owner, so tests about other rules pass the quality
   * gate. "none": only statuses set through the REST route count.
   */
  gate: "pass" | "none";
  /** The files `GET /repos/{owner}/{repo}/pulls/{n}/files` lists. */
  files: Array<{ filename: string; status: string; previous_filename?: string; patch?: string }>;
  /**
   * Check suites on the last commit, as GraphQL's `Commit.checkSuites.nodes`
   * lists them (null nodes and a null `app` allowed). Served only when the
   * query's `withChecks` variable is true; the fake does not filter by App.
   */
  checkSuites?: Array<FakeCheckSuite | null>;
  /** GitHub's count of the App's suites on the last commit; the fixtures' length when missing. */
  checkSuitesTotal?: number;
  /** The repo (`owner/repo`) the head branch is in; the PR's own when missing, null when GitHub no longer has it. */
  headRepo?: string | null;
  /** Its labels; none when missing. */
  labels?: string[];
  /** Its author's account is deleted, for the REST list, read and create answers. */
  authorGone?: boolean;
  /** ISO time GitHub gives as `created_at`; the fake's `now` when missing. */
  createdAt?: string;
  /** When the PR last left draft, was force-pushed and the like, newest last; unset leaves the timeline out of the answer. */
  timeline?: Array<{ type: string; at: string | null }>;
  /** Whether GitHub has more reviews than it returned. */
  moreReviews?: boolean;
  /** Whether it has more only among the reviewers of any access, for the verdicts read (`KlyroChangeVerdicts`). */
  moreReviewers?: boolean;
  /** The oid of the PR's last commit; the head (`headRefOid`) when missing. */
  lastCommitOid?: string;
  /** GitHub's `viewerCanMergeAsAdmin`; false when missing. */
  viewerCanMergeAsAdmin?: boolean;
  /** When the last commit was made; null in the answer when missing. */
  lastCommittedAt?: string;
  /**
   * Every review the PR got, oldest first. `KlyroWaitReview` and
   * `KlyroFindingThreads` are answered only for a pull request that has it,
   * with the comments of the issue of the same number as its conversation.
   * `KlyroChangeReviewTexts` lists them too, none when it is missing.
   */
  reviewHistory?: FakeReview[];
}

/** One review of a pull request's history. */
export interface FakeReview {
  state: string;
  oid: string;
  by: string;
  type?: "User" | "Bot";
  /** Its author can push to the repo; true when missing. */
  writer?: boolean;
  at: string;
  /** Its text; empty when missing. */
  body?: string;
  /** Its author's account is deleted, for the read of its text (`KlyroChangeReviewTexts`). */
  authorGone?: boolean;
  /** GitHub hides it, for the same read. */
  hidden?: boolean;
}

/** What guards a repo's branch: rulesets, and classic protection, which is missing (404), answered with a 403, or hidden behind GitHub's other 404. */
export interface FakeProtection {
  branch: string;
  rulesets: Array<{
    id: number;
    name: string;
    rules: Array<{ type: string; parameters?: Record<string, unknown> }>;
    bypass_actors: Array<{ actor_id: number | null; actor_type: string; bypass_mode: string }>;
  }>;
  /** GitHub always says whether it requires signed commits; it does not here unless this says so. */
  classic?: Record<string, unknown> | "forbidden" | "hidden";
}

/** A review thread. `by` and `type` say who started it when it has no `comments`. */
export interface FakeThread {
  id: string;
  resolved: boolean;
  by?: string;
  type?: "User" | "Bot";
  outdated?: boolean;
  /** `src/a.ts` when missing. */
  path?: string;
  /** Null when missing, as on a thread about a whole file. */
  line?: number;
  /** Oldest first; a reply is added at the end. */
  comments?: FakeThreadComment[];
}

/** A review thread's comment. */
export interface FakeThreadComment {
  /** The full database id, a string of digits; null when GitHub gives none. */
  id: string | null;
  /** Null for a deleted account. */
  author: string | null;
  type?: "User" | "Bot";
  body: string;
  at?: string;
}

/** A check suite as GraphQL returns it, with its latest runs. */
export interface FakeCheckSuite {
  app: { databaseId: number } | null;
  /** `totalCount` is GitHub's count of latest runs in the suite; the nodes' length when missing. */
  checkRuns: { totalCount?: number; nodes: Array<{ databaseId: number; name: string; status: string; conclusion: string | null } | null> };
}

/** A commit status as set through `POST /repos/{owner}/{repo}/statuses/{sha}`. */
export interface FakeStatus {
  repo: string;
  sha: string;
  context: string;
  state: string;
  description?: string;
  creator: string;
}

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly operation?: string;
  /** The variables a GraphQL request sent. */
  readonly variables?: Record<string, unknown>;
  /** The Authorization header a REST request sent. */
  readonly authorization?: string;
  /** The JSON body a REST request sent. */
  readonly body?: Record<string, unknown>;
  /** The query string an Actions request sent. */
  readonly query?: string;
}

/** A workflow run of a repo, of its ci.yml unless `workflow` names another, with its jobs as the jobs list gives them. */
export interface FakeCiRun {
  repo: string;
  id: number;
  runNumber: number;
  headSha: string;
  status: string;
  /** Null leaves `run_attempt` out of the answer. */
  attempt: number | null;
  /** The workflow; ci.yml, named CI, when missing. */
  workflow?: { id: number; name: string };
  /** What started the run; `pull_request` when missing. */
  event?: string;
  conclusion?: string | null;
  /** The repo the run's head came from; `repo` when missing, a fork's name for a fork PR's run, null when GitHub no longer has it. */
  headRepo?: string | null;
  /** The branch the run's head is on, as a read of the one run gives it. */
  headBranch?: string;
  /** The branch whose push started the run; missing for a pull request's run. */
  pushedTo?: string;
  /** The jobs of its earlier attempts, which a read of all attempts gives too. */
  earlierJobs?: FakeCiRun["jobs"];
  jobs: Array<{ name: string; status: string; conclusion: string | null; runner_name: string | null; steps: number }>;
}

/** A job read by its id. The request for its log redirects to `location`, or answers `log` when that is set. */
export interface FakeJob {
  repo: string;
  id: number;
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  steps: Array<{ number: number; name: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null }>;
  /** Null for a job GitHub gives no `html_url` for. */
  htmlUrl?: null;
  location?: string;
  log?: () => Response;
}

/** An artifact of a run. Its archive request redirects to `location`, or answers `archive` when that is set. */
export interface FakeArtifact {
  runId: number;
  id: number;
  name: string;
  size: number;
  expired?: boolean;
  location?: string;
  archive?: () => Response;
}

/** A check run as the App posted it, with the requests that made it. */
export interface FakeCheckRun {
  id: number;
  repo: string;
  name: string;
  headSha: string;
  status: string;
  conclusion?: string;
  completedAt?: string;
  detailsUrl?: string;
  output: { title?: string; summary?: string; annotations: unknown[] };
}

export class FakeGitHub {
  readonly issues = new Map<string, FakeIssue>();
  /** Labels defined per repo, keyed `owner/repo`. */
  readonly repoLabels = new Map<string, Set<string>>();
  readonly requests: FakeRequest[] = [];
  readonly pulls: FakePull[] = [];
  /** Branches a branch read finds, keyed `owner/repo` in lower case. */
  readonly branches = new Map<string, Set<string>>();
  /** The commit a branch is at, keyed `owner/repo:branch` with the repo in lower case; forty times "a" for one that is not here. */
  readonly branchHeads = new Map<string, string>();
  /** The commits made over the git routes, by their id: what each stands on and the files of its tree that differ from there. */
  readonly commits = new Map<string, { readonly parents: readonly string[]; readonly message: string; readonly author?: unknown; readonly files: ReadonlyArray<{ readonly path: string; readonly mode: string; readonly content: string }> }>();
  private readonly trees = new Map<string, ReadonlyArray<{ readonly path: string; readonly mode: string; readonly content: string }>>();
  /** Runs before a request is answered: it may answer it itself, throw as a lost connection does, or wait. */
  intercept: (method: string, path: string) => Promise<Response | undefined> | Response | undefined = () => undefined;
  /** Default branches, keyed `owner/repo` in lower case; `main` for a repo that is not here. */
  readonly defaultBranches = new Map<string, string>();
  /** What guards a repo's branch, keyed `owner/repo` in lower case; the protection routes answer only for a repo that is here. */
  readonly protections = new Map<string, FakeProtection>();
  /** Bodies of merge requests, so tests can check the method and head sha. */
  readonly merges: Array<Record<string, unknown>> = [];
  /** The login of the token the client reads with. */
  viewer = "owner";
  /** Commit statuses, oldest first. */
  readonly statuses: FakeStatus[] = [];
  /** The signed-in login, which sets statuses: the same token as `viewer`. */
  get login(): string {
    return this.viewer;
  }
  /** When set, every request answers with this rate-limit error. */
  rateLimitedUntilEpochSeconds: number | undefined;
  /** Adding a blocker is refused with a 422, or done and answered with a 500. */
  failAddBlocker: "refused" | "lost" | undefined;
  /** When true, making an issue a sub-issue fails. */
  failSubIssue = false;
  /**
   * When true, adding labels to an issue fails. It answers 422, which Octokit
   * does not retry: a 500 would be retried with real waits.
   */
  failAddLabels = false;
  /** When true, an issue is opened without the labels asked for, and with no error, as GitHub does for a sign-in that cannot push. */
  dropNewLabels = false;
  /** When true, making an issue a sub-issue fails as GitHub does at its limit of sub-issues per parent. */
  subIssueLimit = false;
  /** The owner's Klyro GitHub App: its installation id and the token it hands out. */
  appInstallationId = 4242;
  readonly installationToken = "ghs_FakeInstallationToken0123456789";
  /** Answers `GET /repos/{o}/{r}/installation` with this status, when set. */
  failInstallation: number | undefined;
  /** Repos (`owner/repo`, lowercase) the App is not installed on: their installation read answers 404. */
  readonly notInstalledOn = new Set<string>();
  /** The installation's permissions and `suspended_at`, as `GET /repos/{o}/{r}/installation` answers them. */
  installationPermissions: Record<string, string> = { checks: "write", metadata: "read" };
  installationSuspendedAt: string | null = null;
  /** The App as `GET /app` answers it, or that call's status when `failApp` is set. */
  appSlug = "klyro-checks";
  appPermissions: Record<string, string> = { checks: "write", metadata: "read" };
  failApp: number | undefined;
  /** Answers `POST /app/installations/{id}/access_tokens` with this status, when set. */
  failAccessToken: number | undefined;
  /** Answers the nth check-run call (0 the create, then each PATCH) with this status. */
  failCheckRunCall: { index: number; status: number } | undefined;
  /** Check runs the App posted, and each call made on them. */
  readonly checkRuns: FakeCheckRun[] = [];
  readonly checkRunCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
  private nextCheckRunId = 900;
  /** Workflow runs the Actions routes answer with. */
  readonly ciRuns: FakeCiRun[] = [];
  /** Artifacts the Actions routes answer with, listed in this order. */
  readonly artifacts: FakeArtifact[] = [];
  /** The jobs the routes of one job answer with, apart from those of `ciRuns`. */
  readonly jobs: FakeJob[] = [];
  /** The run ids `POST .../rerun-failed-jobs` was called with. */
  readonly reruns: number[] = [];

  /** The time the fake stamps on issues it creates. */
  now = "2026-12-10T12:00:00Z";
  /** How many issues `POST /repos/{o}/{r}/issues` created. */
  created = 0;

  /** An issue's database id, as REST gives it: stable and unlike its number. */
  static idOf(issue: FakeIssue): number {
    let h = 7;
    for (const c of `${issue.owner}/${issue.repo}#${issue.number}`.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) % 1_000_000_007;
    return h;
  }

  /** A repo's database id: names ignore case, and no two repos share one. */
  static repoIdOf(repo: string): number {
    let h = 11;
    for (const c of repo.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) % 1_000_000_007;
    return h;
  }

  /** A pull request's GraphQL node id. */
  static nodeIdOf(pull: Pick<FakePull, "owner" | "repo" | "number">): string {
    return `PR_${pull.owner}_${pull.repo}_${pull.number}`.toLowerCase();
  }

  /** When true, reading an issue's brief fails, without the retries an outage gets. */
  failIssueBrief = false;
  /** Issues, `owner/repo#n` in lower case, a batched read cannot give, with the message GitHub gives instead. */
  readonly failBatched = new Map<string, string>();

  addIssue(ref: string, fields: Partial<Omit<FakeIssue, "owner" | "repo" | "number">> = {}): FakeIssue {
    const [owner = "", rest = ""] = ref.split("/");
    const [repo = "", num = ""] = rest.split("#");
    const issue: FakeIssue = {
      owner,
      repo,
      number: Number(num),
      title: fields.title ?? `Issue ${ref}`,
      body: fields.body ?? "",
      comments: fields.comments ?? [],
      state: fields.state ?? "OPEN",
      labels: fields.labels ?? [],
      subIssues: fields.subIssues ?? [],
      blockedBy: fields.blockedBy ?? [],
      hiddenBlockers: fields.hiddenBlockers ?? 0,
      author: fields.author ?? "owner",
      lastEditedBy: fields.lastEditedBy ?? null,
      edits: fields.edits ?? (fields.lastEditedBy ? [{ body: null, by: fields.author ?? "owner" }, { body: fields.body ?? "", by: fields.lastEditedBy }] : [{ body: fields.body ?? "", by: fields.author ?? "owner" }]),
      createdAt: fields.createdAt ?? this.now,
      updatedAt: fields.updatedAt ?? fields.createdAt ?? this.now,
    };
    this.issues.set(ref.toLowerCase(), issue);
    return issue;
  }

  /** Changes an issue's body as `login`. The stricter reading of GitHub: the same body again is no edit, so its editor stays. */
  editBody(ref: string, login: string, body: string): void {
    const issue = this.issue(ref);
    if (issue.body === body) return;
    issue.body = body;
    issue.lastEditedBy = login;
    issue.edits.push({ body, by: login });
  }

  /** The database id the next comment gets. */
  private nextCommentId = 9001;

  /** Adds a comment to an issue, as `author` (the owner by default). */
  addComment(ref: string, body: string, author = "owner"): FakeComment {
    const issue = this.issue(ref);
    const id = this.nextCommentId++;
    const comment: FakeComment = { id, author, url: `${htmlUrl(issue)}#issuecomment-${id}`, body };
    issue.comments.push(comment);
    return comment;
  }

  addPull(ref: string, fields: Partial<Omit<FakePull, "owner" | "repo" | "number">> = {}): FakePull {
    const [owner = "", rest = ""] = ref.split("/");
    const [repo = "", num = ""] = rest.split("#");
    const pull: FakePull = {
      owner,
      repo,
      number: Number(num),
      state: "OPEN",
      isDraft: false,
      author: "owner",
      headRefName: `klyro/${num}`,
      headRefOid: "a".repeat(40),
      baseRefName: "main",
      defaultBranch: "main",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      checks: "SUCCESS",
      reviews: [{ state: "APPROVED", oid: fields.headRefOid ?? "a".repeat(40) }],
      closes: [],
      title: `Pull ${ref}`,
      body: "",
      gate: "pass",
      files: [],
      ...fields,
    };
    this.pulls.push(pull);
    return pull;
  }

  issue(ref: string): FakeIssue {
    const issue = this.issues.get(ref.toLowerCase());
    if (issue === undefined) throw new Error(`fake: no issue ${ref}`);
    return issue;
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (this.rateLimitedUntilEpochSeconds !== undefined) {
      this.requests.push({ method, path: url.pathname });
      return json(403, { message: "API rate limit exceeded" }, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(this.rateLimitedUntilEpochSeconds),
      });
    }
    if (url.pathname === "/graphql") return this.graphql(body);
    const authorization = new Headers(init?.headers).get("authorization") ?? undefined;
    this.requests.push({
      method,
      path: decodeURIComponent(url.pathname),
      ...(authorization !== undefined ? { authorization } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(url.pathname.includes("/actions/") ? { query: url.search } : {}),
    });
    const path = decodeURIComponent(url.pathname);
    return (await this.intercept(method, path)) ?? this.rest(method, path, body, url.search);
  }) as typeof fetch;

  private graphql(body: { query: string; variables: Record<string, unknown> }): Response {
    const operation = /(?:query|mutation) (\w+)/.exec(body.query)?.[1] ?? (body.query.includes("viewer {") ? "viewer" : "unknown");
    this.requests.push({ method: "POST", path: "/graphql", operation, variables: body.variables ?? {} });
    if (operation === "viewer") {
      return json(200, { data: { viewer: { login: this.login }, rateLimit: { remaining: 5000, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } });
    }
    if (operation === "KlyroIssueBriefs" || operation === "KlyroLinkedChanges") return this.batch(operation, body);
    const v = body.variables;
    const issue = this.issues.get(`${v.owner}/${v.repo}#${v.number}`.toLowerCase());
    if (operation === "KlyroTrack") {
      if (issue === undefined) return json(200, {
        data: { repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      const all = issue.subIssues.map((ref) => this.issue(ref));
      const page = all.slice(0, 100);
      const hasNextPage = all.length > 100;
      return json(200, {
        data: {
          repository: {
            issue: {
              ...this.issueFields(issue),
              subIssues: {
                pageInfo: { hasNextPage },
                nodes: page.map((sub) => this.ticketFields(sub)),
              },
            },
          },
        },
      });
    }
    if (operation === "KlyroIssueBrief") {
      if (this.failIssueBrief) return json(200, { errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] });
      // Answer only fields real GitHub has, so a wrong field fails here as it would live.
      const unknown = graphqlNames(body.query).filter((name) => !ISSUE_BRIEF_NAMES.has(name));
      if (unknown.length > 0) {
        return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'Issue'` })) });
      }
      if (issue === undefined) return json(200, {
        data: { viewer: { login: this.viewer }, repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      return json(200, { data: { viewer: { login: this.viewer }, repository: { issue: this.briefFields(issue) } } });
    }
    if (operation === "KlyroBodyHistory") {
      const unknown = graphqlNames(body.query).filter((name) => !BODY_HISTORY_NAMES.has(name));
      if (unknown.length > 0) return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'Issue'` })) });
      if (issue === undefined) return json(200, {
        data: { viewer: { login: this.viewer }, repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      const at = "2026-12-10T10:00:00Z";
      const first = Number(/userContentEdits\(first: (\d+)\)/.exec(body.query)?.[1] ?? 0);
      // GitHub gives no entry for the text of an issue that was never edited.
      const edits = issue.lastEditedBy === null ? [] : [...issue.edits].reverse().slice(0, first);
      const nodes = edits.map((e) => ({ editedAt: at, deletedAt: null, diff: e.body, editor: { __typename: "User", login: e.by } }));
      return json(200, {
        data: {
          viewer: { login: this.viewer },
          repository: {
            issue: { body: issue.body, createdAt: issue.createdAt, lastEditedAt: issue.lastEditedBy === null ? null : at, author: { __typename: "User", login: issue.author }, userContentEdits: { nodes } },
          },
        },
      });
    }
    if (operation === "KlyroResultComment") {
      const unknown = graphqlNames(body.query).filter((name) => !RESULT_COMMENT_NAMES.has(name));
      if (unknown.length > 0) {
        return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'Issue'` })) });
      }
      if (issue === undefined) return json(200, {
        data: { viewer: { login: this.viewer }, repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      const last = Number(/comments\(last: (\d+)\)/.exec(body.query)?.[1] ?? 0);
      return json(200, {
        data: {
          viewer: { login: this.viewer },
          repository: {
            issue: {
              comments: { nodes: issue.comments.slice(-last).map((c) => ({
                databaseId: c.id,
                url: c.url,
                body: c.body,
                author: { login: c.author },
                lastEditedAt: c.editedBy === undefined ? null : "2026-12-10T10:00:00Z",
                editor: c.editedBy === undefined ? null : { login: c.editedBy },
                userContentEdits: { nodes: c.editedBy === undefined ? [] : [{ editor: { login: c.editedBy } }] },
              })) },
            },
          },
        },
      });
    }
    if (operation === "KlyroIssueConversation") {
      const unknown = graphqlNames(body.query).filter((name) => !ISSUE_CONVERSATION_NAMES.has(name));
      if (unknown.length > 0) return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'Issue'` })) });
      // A pull request's number is no issue here, though the fake keeps its conversation as one.
      const isPull = this.pulls.some((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${v.owner}/${v.repo}#${v.number}`.toLowerCase());
      if (issue === undefined || isPull) return json(200, {
        data: { repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      return json(200, { data: { repository: { issue: { title: issue.title, body: issue.body, state: issue.state, comments: this.commentsPage(issue, v.after) } } } });
    }
    if (operation === "KlyroTicket") {
      if (issue === undefined) return json(200, {
        data: { repository: { issue: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "issue"], message: `Could not resolve to an Issue with the number of ${v.number}.` }],
      });
      const parent = [...this.issues.values()].find((p) =>
        p.subIssues.some((ref) => ref.toLowerCase() === `${issue.owner}/${issue.repo}#${issue.number}`.toLowerCase()),
      );
      return json(200, {
        data: {
          repository: {
            issue: {
              ...this.ticketFields(issue),
              parent: parent ? { number: parent.number, repository: { nameWithOwner: `${parent.owner}/${parent.repo}` } } : null,
            },
          },
        },
      });
    }
    if (operation === "KlyroPullDetails") {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${v.owner}/${v.repo}#${v.number}`.toLowerCase());
      if (pull === undefined) return json(200, {
        data: { repository: { pullRequest: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "pullRequest"], message: `Could not resolve to a PullRequest with the number of ${v.number}.` }],
      });
      return json(200, { data: { repository: { pullRequest: this.pullFields(pull, body.query, body.variables) } } });
    }
    if (operation === "KlyroClosedIssues") {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${v.owner}/${v.repo}#${v.number}`.toLowerCase());
      if (pull === undefined) return json(200, { data: { repository: { pullRequest: null } } });
      const nodes = pull.closes.map((ref) => ({ number: Number(ref.split("#")[1]), repository: { nameWithOwner: ref.split("#")[0] } }));
      return json(200, { data: { repository: { pullRequest: { closingIssuesReferences: pull.closedIssues === undefined ? { totalCount: nodes.length, nodes } : pull.closedIssues } } } });
    }
    if (operation === "KlyroChangeChecks") {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${v.owner}/${v.repo}#${v.number}`.toLowerCase());
      if (pull === undefined) return json(200, { data: { repository: { pullRequest: null } } });
      const nodes = pull.headChecks ?? [];
      const contexts = { totalCount: pull.headChecksTotal ?? nodes.length, nodes };
      const commit = { oid: pull.lastCommitOid ?? pull.headRefOid, statusCheckRollup: { contexts } };
      return json(200, { data: { repository: { pullRequest: { headRefOid: pull.headRefOid, commits: { nodes: [{ commit }] } } } } });
    }
    if (operation === "KlyroChangeVerdicts") {
      const unknown = graphqlNames(body.query).filter((name) => !CHANGE_VERDICTS_NAMES.has(name));
      if (unknown.length > 0) return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'PullRequest'` })) });
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${v.owner}/${v.repo}#${v.number}`.toLowerCase());
      if (pull === undefined) return json(200, {
        data: { repository: { pullRequest: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "pullRequest"], message: `Could not resolve to a PullRequest with the number of ${v.number}.` }],
      });
      return json(200, { data: { repository: { pullRequest: this.verdictFields(pull) } } });
    }
    if (operation === "KlyroWaitReview" || operation === "KlyroFindingThreads") {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${v.owner}/${v.repo}#${v.number}`.toLowerCase());
      if (pull?.reviewHistory !== undefined) {
        const names = operation === "KlyroWaitReview" ? WAIT_REVIEW_NAMES : FINDING_THREADS_NAMES;
        const unknown = graphqlNames(body.query).filter((name) => !names.has(name));
        if (unknown.length > 0) return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'PullRequest'` })) });
        const pullRequest = operation === "KlyroWaitReview" ? this.waitFields(pull, body.query) : this.findingFields(pull, body.query);
        return json(200, { data: { repository: { pullRequest } } });
      }
    }
    if (operation === "KlyroReviewThreads") {
      const unknown = graphqlNames(body.query).filter((name) => !REVIEW_THREADS_NAMES.has(name));
      if (unknown.length > 0) return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'PullRequest'` })) });
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${v.owner}/${v.repo}#${v.number}`.toLowerCase());
      if (pull === undefined) return json(200, {
        data: { repository: { pullRequest: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "pullRequest"], message: `Could not resolve to a PullRequest with the number of ${v.number}.` }],
      });
      return json(200, { data: { repository: { pullRequest: { state: pull.state, reviewThreads: this.threadsPage(pull, v.after) } } } });
    }
    if (operation === "KlyroChangeComments" || operation === "KlyroChangeReviewTexts") {
      const names = operation === "KlyroChangeComments" ? CHANGE_COMMENTS_NAMES : CHANGE_REVIEW_TEXTS_NAMES;
      const unknown = graphqlNames(body.query).filter((name) => !names.has(name));
      if (unknown.length > 0) return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'PullRequest'` })) });
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${v.owner}/${v.repo}#${v.number}`.toLowerCase());
      if (pull === undefined) return json(200, {
        data: { repository: { pullRequest: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "pullRequest"], message: `Could not resolve to a PullRequest with the number of ${v.number}.` }],
      });
      const list = operation === "KlyroChangeComments" ? { comments: this.commentsPage(pull, v.after) } : { reviews: this.reviewTextsPage(pull, v.after) };
      return json(200, { data: { repository: { pullRequest: { state: pull.state, ...list } } } });
    }
    if (operation === "KlyroResolveThread") {
      const thread = this.pulls.flatMap((p) => p.threads ?? []).find((t) => t.id === v.id);
      if (thread === undefined) return json(200, {
        data: { resolveReviewThread: null },
        errors: [{ type: "NOT_FOUND", path: ["resolveReviewThread"], message: `Could not resolve to a node with the global id of '${v.id}'` }],
      });
      thread.resolved = true;
      return json(200, { data: { resolveReviewThread: { thread: { isResolved: true } } } });
    }
    if (operation === "KlyroMarkReady") {
      const pull = this.pulls.find((p) => FakeGitHub.nodeIdOf(p) === v.id);
      if (pull === undefined) return json(200, {
        data: { markPullRequestReadyForReview: null },
        errors: [{ type: "NOT_FOUND", path: ["markPullRequestReadyForReview"], message: `Could not resolve to a node with the global id of '${v.id}'` }],
      });
      pull.isDraft = false;
      return json(200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    }
    return json(200, { errors: [{ message: `fake: unknown operation ${operation}` }] });
  }

  /** The PR's reviews of these states, or of any, as the query's `last` cuts them, oldest first. */
  private historyFields(p: FakePull, query: string, states?: string[]): Array<Record<string, unknown>> {
    return (p.reviewHistory ?? [])
      .map((r, i) => ({ id: `PRR_${p.number}_${i}`, state: r.state, submittedAt: r.at, authorCanPushToRepository: r.writer !== false, author: { __typename: r.type ?? "User", login: r.by }, commit: { oid: r.oid } }))
      .filter((r) => states === undefined || states.includes(r.state))
      .slice(-lastOf(query, "reviews"));
  }

  private commentsOf(p: FakePull): FakeComment[] {
    return this.issues.get(`${p.owner}/${p.repo}#${p.number}`.toLowerCase())?.comments ?? [];
  }

  private conversation(p: FakePull, query: string): FakeComment[] {
    return this.commentsOf(p).slice(-lastOf(query, "comments"));
  }

  /** The answer to the review wait's read. */
  private waitFields(p: FakePull, query: string): Record<string, unknown> {
    const commit = { oid: p.lastCommitOid ?? p.headRefOid, statusCheckRollup: p.checks === null ? null : { state: p.checks } };
    return {
      state: p.state,
      headRefOid: p.headRefOid,
      reviewDecision: p.reviewDecision,
      author: { login: p.author },
      commits: { nodes: [{ commit }] },
      reviews: { nodes: this.historyFields(p, query) },
      comments: {
        nodes: this.conversation(p, query).map((c) => ({
          id: `IC_${c.id}`,
          createdAt: c.at ?? this.now,
          lastEditedAt: c.editedBy === undefined ? null : (c.editedAt ?? "2026-12-10T10:00:00Z"),
          author: c.author === null ? null : { __typename: c.type ?? "User", login: c.author },
        })),
      },
    };
  }

  /** The answer to the held-finding read: each thread with its first 100 comments and GitHub's count of them. */
  private findingFields(p: FakePull, query: string): Record<string, unknown> {
    const by = (login: string | null, type: "User" | "Bot" = "User") => (login === null ? null : { __typename: type, login });
    return {
      author: { login: p.author },
      headRefOid: p.headRefOid,
      commits: { nodes: [{ commit: { oid: p.lastCommitOid ?? p.headRefOid, committedDate: p.lastCommittedAt ?? null } }] },
      reviews: { nodes: this.historyFields(p, query, query.includes("states: [CHANGES_REQUESTED]") ? ["CHANGES_REQUESTED"] : undefined) },
      changesOrDismissed: { nodes: this.historyFields(p, query, query.includes("states: [CHANGES_REQUESTED, DISMISSED]") ? ["CHANGES_REQUESTED", "DISMISSED"] : undefined) },
      reviewThreads: {
        nodes: (p.threads ?? []).slice(0, 100).map((t) => {
          const comments = threadComments(t);
          return {
            id: t.id,
            path: t.path ?? "src/a.ts",
            line: t.line ?? null,
            comments: {
              totalCount: comments.length,
              nodes: comments.slice(0, 100).map((c) => ({ author: by(c.author, c.type), body: c.body, createdAt: c.at ?? "2026-12-10T10:00:00Z" })),
            },
          };
        }),
      },
      comments: {
        nodes: this.conversation(p, query).map((c) => ({
          author: by(c.author, c.type),
          editor: by(c.editedBy ?? null, c.editedByType),
          body: c.body,
          createdAt: c.at ?? this.now,
          lastEditedAt: c.editedBy === undefined ? null : (c.editedAt ?? "2026-12-10T10:00:00Z"),
        })),
        pageInfo: { hasPreviousPage: this.commentsOf(p).length > lastOf(query, "comments") },
      },
      viewerCanMergeAsAdmin: p.viewerCanMergeAsAdmin === true,
    };
  }

  /** The answer to the verdicts read: the writers' reviews and everybody's, a review in both under one id. */
  private verdictFields(p: FakePull): Record<string, unknown> {
    const all = p.reviews.map((r, i) => ({ writer: r.writer !== false, node: { id: r.id ?? `PRR_${i}`, state: r.state, author: reviewAuthor(r), commit: { oid: r.oid } } }));
    const list = (reviews: typeof all, hasNextPage: boolean) => ({ pageInfo: { hasNextPage }, nodes: reviews.map((r) => r.node) });
    return {
      state: p.state,
      headRefOid: p.headRefOid,
      reviewDecision: p.reviewDecision,
      author: { login: p.author },
      writers: list(all.filter((r) => r.writer), p.moreReviews === true),
      everybody: list(all, p.moreReviews === true || p.moreReviewers === true),
    };
  }

  /** One page of 100 threads after a cursor, each with its first 100 comments. */
  private threadsPage(pull: FakePull, after: unknown): Record<string, unknown> {
    return pageAfter(pull.threads ?? [], after, (t) => {
      const comments = threadComments(t);
      return {
        id: t.id,
        isResolved: t.resolved,
        isOutdated: t.outdated === true,
        path: t.path ?? "src/a.ts",
        line: t.line ?? null,
        comments: {
          pageInfo: { hasNextPage: comments.length > 100 },
          nodes: comments.slice(0, 100).map((c) => ({
            fullDatabaseId: c.id,
            author: c.author === null ? null : { __typename: c.type ?? "User", login: c.author },
            createdAt: c.at ?? "2026-12-10T10:00:00Z",
            url: discussionUrl(pull, c.id),
            body: c.body,
          })),
        },
      };
    });
  }

  /** One page of 100 conversation comments of a pull request or an issue after a cursor. */
  private commentsPage(on: Pick<FakePull, "owner" | "repo" | "number">, after: unknown): Record<string, unknown> {
    const all = this.issues.get(`${on.owner}/${on.repo}#${on.number}`.toLowerCase())?.comments ?? [];
    return pageAfter(all, after, (c) => ({
      fullDatabaseId: String(c.id),
      author: c.authorGone === true ? null : { __typename: c.type ?? "User", login: c.author },
      createdAt: c.at ?? this.now,
      url: c.url,
      body: c.body,
      isMinimized: c.hidden === true,
      lastEditedAt: c.editedBy === undefined ? null : (c.editedAt ?? "2026-12-10T10:00:00Z"),
      editor: c.editedBy === undefined ? null : { __typename: c.editedByType ?? "User", login: c.editedBy },
    }));
  }

  /** One page of 100 reviews after a cursor, with their texts. A pending one has no time. */
  private reviewTextsPage(pull: FakePull, after: unknown): Record<string, unknown> {
    const all = (pull.reviewHistory ?? []).map((review, i) => ({ ...review, id: 7001 + i }));
    return pageAfter(all, after, (r) => ({
      fullDatabaseId: String(r.id),
      author: r.authorGone === true ? null : { __typename: r.type ?? "User", login: r.by },
      state: r.state,
      submittedAt: r.state === "PENDING" ? null : r.at,
      url: `https://github.com/${pull.owner}/${pull.repo}/pull/${pull.number}#pullrequestreview-${r.id}`,
      body: r.body ?? "",
      isMinimized: r.hidden === true,
    }));
  }

  /**
   * A batched read (src/github/batch.ts): each alias answered as GitHub
   * answers it, a missing issue as null with an error on its own path.
   */
  private batch(operation: "KlyroIssueBriefs" | "KlyroLinkedChanges", body: { query: string; variables: Record<string, unknown> }): Response {
    if (operation === "KlyroIssueBriefs" && this.failIssueBrief) return json(200, { errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] });
    const names = operation === "KlyroIssueBriefs" ? ISSUE_BRIEF_NAMES : LINKED_CHANGES_NAMES;
    const unknown = graphqlNames(body.query).filter((name) => name !== operation && !/^t\d+$/.test(name) && !names.has(name));
    if (unknown.length > 0) return json(200, { errors: unknown.map((name) => ({ message: `Field '${name}' doesn't exist on type 'Issue'` })) });
    const data: Record<string, unknown> = { viewer: { login: this.viewer } };
    const errors: unknown[] = [];
    for (const [, alias = "", i = ""] of body.query.matchAll(/^\s*(t(\d+)): repository\(/gm)) {
      const { [`owner${i}`]: owner, [`repo${i}`]: repo, [`number${i}`]: number } = body.variables;
      const key = `${owner}/${repo}#${number}`.toLowerCase();
      const issue = this.issues.get(key);
      const failure = this.failBatched.get(key);
      if (issue === undefined || failure !== undefined) {
        data[alias] = { issue: null };
        errors.push(failure !== undefined ? { type: "FORBIDDEN", path: [alias, "issue"], message: failure } : { type: "NOT_FOUND", path: [alias, "issue"], message: `Could not resolve to an Issue with the number of ${number}.` });
        continue;
      }
      data[alias] = {
        issue:
          operation === "KlyroIssueBriefs"
            ? this.briefFields(issue)
            : {
                closedByPullRequestsReferences: {
                  nodes: this.pulls
                    .filter((p) => p.closes.some((ref) => ref.toLowerCase() === key))
                    .map((p) => ({
                      number: p.number,
                      url: `https://github.com/${p.owner}/${p.repo}/pull/${p.number}`,
                      state: p.state,
                      isDraft: p.isDraft,
                      mergedAt: p.state === "MERGED" ? "2026-12-10T11:00:00Z" : null,
                      headRefName: p.headRefName,
                      headRefOid: p.headRefOid,
                      baseRefName: p.baseRefName,
                      author: { login: p.author },
                      repository: { nameWithOwner: `${p.owner}/${p.repo}`, defaultBranchRef: p.defaultBranch === null ? null : { name: p.defaultBranch } },
                    })),
                },
              },
      };
    }
    return json(200, { data, ...(errors.length > 0 ? { errors } : {}) });
  }

  private pullFields(p: FakePull, query: string, variables: Record<string, unknown>): Record<string, unknown> {
    return {
      number: p.number,
      url: `https://github.com/${p.owner}/${p.repo}/pull/${p.number}`,
      state: p.state,
      isDraft: p.isDraft,
      mergedAt: p.state === "MERGED" ? "2026-12-10T11:00:00Z" : null,
      headRefName: p.headRefName,
      headRefOid: p.headRefOid,
      baseRefName: p.baseRefName,
      mergeable: p.mergeable,
      mergeStateStatus: p.mergeStateStatus,
      reviewDecision: p.reviewDecision,
      author: { login: p.author },
      repository: { nameWithOwner: `${p.owner}/${p.repo}`, defaultBranchRef: p.defaultBranch === null ? null : { name: p.defaultBranch } },
      commits: {
        nodes: [
          {
            commit: {
              oid: p.lastCommitOid ?? p.headRefOid,
              statusCheckRollup:
                p.checks === null
                  ? null
                  : {
                      state: p.checks,
                      ...(p.rollupContexts !== undefined ? { contexts: { pageInfo: { hasNextPage: false }, nodes: p.rollupContexts } } : {}),
                    },
              status: { contexts: this.contextsOf(p) },
              // @include(if: $withChecks): GitHub leaves the field out when it is false.
              ...(variables["withChecks"] === true ? { checkSuites: this.checkSuitesOf(p) } : {}),
            },
          },
        ],
      },
      closingIssuesReferences: { totalCount: p.closes.length },
      latestOpinionatedReviews: {
        pageInfo: { hasNextPage: p.moreReviews === true },
        nodes: p.reviews
          // GitHub drops reviewers without write access when writersOnly is set.
          .filter((r) => r.writer !== false || !query.includes("writersOnly: true"))
          .map((r) => ({
            id: r.id ?? null,
            submittedAt: r.at ?? null,
            state: r.state,
            author: reviewAuthor(r),
            commit: { oid: r.oid },
          })),
      },
      reviewThreads: {
        nodes: (p.threads ?? []).map((t) => ({
          id: t.id,
          isResolved: t.resolved,
          comments: { nodes: threadComments(t).slice(0, 1).map((c) => ({ author: c.author === null ? null : { __typename: c.type ?? "User", login: c.author } })) },
        })),
      },
      ...(p.timeline !== undefined ? { timelineItems: { nodes: p.timeline.filter((e) => new RegExp(`itemTypes: \\[[^\\]]*\\b${e.type}\\b`).test(query)).slice(-1).map((e) => ({ createdAt: e.at })) } } : {}),
    };
  }

  private briefFields(issue: FakeIssue): Record<string, unknown> {
    const edited = issue.lastEditedBy !== null;
    return {
      body: issue.body,
      state: issue.state,
      labels: { totalCount: issue.labels.length, nodes: issue.labels.map((name) => ({ name })) },
      author: { login: issue.author },
      lastEditedAt: edited ? "2026-12-10T10:00:00Z" : null,
      editor: edited ? { login: issue.lastEditedBy } : null,
      userContentEdits: { nodes: edited ? [{ editor: { login: issue.lastEditedBy } }, { editor: { login: issue.author } }] : [] },
    };
  }

  /** The fixtures as GraphQL's `checkSuites` connection, with each count GitHub would send. */
  private checkSuitesOf(p: FakePull) {
    const nodes = (p.checkSuites ?? []).map((s) =>
      s === null ? null : { ...s, checkRuns: { totalCount: s.checkRuns.totalCount ?? s.checkRuns.nodes.length, nodes: s.checkRuns.nodes } },
    );
    return { totalCount: p.checkSuitesTotal ?? nodes.length, nodes };
  }

  /** The newest status per context on the PR's head, as GitHub's `Commit.status.contexts` lists them. */
  private contextsOf(p: FakePull) {
    const all = [
      ...(p.gate === "pass"
        ? ["klyro/security", "klyro/review", "klyro/proof"].map((context) => ({ context, state: "SUCCESS", creator: this.login, description: "" }))
        : []),
      ...this.statuses
        .filter((st) => st.repo.toLowerCase() === `${p.owner}/${p.repo}`.toLowerCase() && st.sha === p.headRefOid)
        .map((st) => ({ context: st.context, state: st.state.toUpperCase(), creator: st.creator, description: st.description ?? "" })),
    ];
    const newest = new Map(all.map((c) => [c.context, c]));
    return [...newest.values()].map((c) => ({ context: c.context, state: c.state, description: c.description, creator: { login: c.creator } }));
  }

  private issueFields(issue: FakeIssue) {
    return {
      number: issue.number,
      title: issue.title,
      url: `https://github.com/${issue.owner}/${issue.repo}/issues/${issue.number}`,
      state: issue.state,
      labels: { totalCount: issue.labels.length, nodes: issue.labels.slice(0, 100).map((name) => ({ name })) },
    };
  }

  private ticketFields(issue: FakeIssue) {
    const blockers = issue.blockedBy.map((ref) => this.issue(ref));
    return {
      ...this.issueFields(issue),
      repository: { nameWithOwner: `${issue.owner}/${issue.repo}` },
      blockedBy: {
        totalCount: blockers.length,
        nodes: blockers.slice(0, 25).map((b) => ({
          number: b.number,
          state: b.state,
          repository: { nameWithOwner: `${b.owner}/${b.repo}` },
        })),
      },
      issueDependenciesSummary: { totalBlockedBy: blockers.length + issue.hiddenBlockers },
    };
  }

  private rest(method: string, path: string, body: Record<string, unknown> | undefined, search = ""): Response {
    let m = /^\/repos\/([^/]+)\/([^/]+)\/labels\/(.+)$/.exec(path);
    if (m && method === "GET") {
      // As GitHub does, one label is looked up ignoring case and answered as it is written.
      const wanted = decodeURIComponent(m[3] ?? "").toLowerCase();
      const name = [...this.labelsOf(`${m[1]}/${m[2]}`)].find((label) => label.toLowerCase() === wanted);
      return name === undefined ? json(404, { message: "Not Found" }) : json(200, { name });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/labels$/.exec(path);
    if (m) {
      const labels = this.labelsOf(`${m[1]}/${m[2]}`);
      if (method === "GET") return json(200, [...labels].map((name) => ({ name })));
      if (method === "POST") {
        const name = String(body?.name);
        if (labels.has(name)) return json(422, { message: "Validation Failed", errors: [{ resource: "Label", code: "already_exists", field: "name" }] });
        labels.add(name);
        return json(201, { name });
      }
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/.exec(path);
    if (m && method === "PUT") {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${m?.[1]}/${m?.[2]}#${m?.[3]}`.toLowerCase());
      if (pull === undefined) return json(404, { message: "Not Found" });
      this.merges.push({ pull: `${pull.owner}/${pull.repo}#${pull.number}`, ...body });
      if (body?.sha !== undefined && body.sha !== pull.headRefOid) return json(409, { message: "Head branch was modified. Review and try the merge again." });
      if (pull.state !== "OPEN") return json(405, { message: "Pull Request is not mergeable" });
      pull.state = "MERGED";
      return json(200, { merged: true, sha: "m".repeat(40) });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
    if (m && method === "GET") {
      if (this.failInstallation !== undefined) return json(this.failInstallation, { message: "Not Found" });
      if (this.notInstalledOn.has(`${m[1]}/${m[2]}`.toLowerCase())) return json(404, { message: "Not Found" });
      return json(200, {
        id: this.appInstallationId,
        account: { login: m[1] },
        permissions: this.installationPermissions,
        suspended_at: this.installationSuspendedAt,
      });
    }
    if (path === "/app" && method === "GET") {
      if (this.failApp !== undefined) return json(this.failApp, { message: "A JSON web token could not be decoded" });
      return json(200, { id: 1, slug: this.appSlug, permissions: this.appPermissions });
    }
    m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (m && method === "POST") {
      if (this.failAccessToken !== undefined) return json(this.failAccessToken, { message: "Validation Failed" });
      if (Number(m[1]) !== this.appInstallationId) return json(404, { message: "Not Found" });
      return json(201, { token: this.installationToken, expires_at: "2026-12-10T13:00:00Z", permissions: body?.permissions });
    }
    if (path === "/installation/token" && method === "DELETE") return new Response(null, { status: 204 });
    m = /^\/repos\/([^/]+)\/([^/]+)\/check-runs(?:\/(\d+))?$/.exec(path);
    if (m && ((method === "POST" && m[3] === undefined) || (method === "PATCH" && m[3] !== undefined))) {
      const index = this.checkRunCalls.length;
      this.checkRunCalls.push({ method, body: body ?? {} });
      const fail = this.failCheckRunCall;
      if (fail !== undefined && fail.index === index) return json(fail.status, { message: "Validation Failed" });
      const output = (body?.output ?? {}) as { title?: string; summary?: string; annotations?: unknown[] };
      if (method === "POST") {
        const run: FakeCheckRun = {
          id: this.nextCheckRunId++,
          repo: `${m[1]}/${m[2]}`,
          name: String(body?.name),
          headSha: String(body?.head_sha),
          status: String(body?.status ?? "queued"),
          ...(typeof body?.conclusion === "string" ? { conclusion: body.conclusion } : {}),
          ...(typeof body?.completed_at === "string" ? { completedAt: body.completed_at } : {}),
          ...(typeof body?.details_url === "string" ? { detailsUrl: body.details_url } : {}),
          output: { ...(output.title !== undefined ? { title: output.title } : {}), ...(output.summary !== undefined ? { summary: output.summary } : {}), annotations: [...(output.annotations ?? [])] },
        };
        this.checkRuns.push(run);
        return json(201, { id: run.id, name: run.name, status: run.status });
      }
      const run = this.checkRuns.find((r) => r.id === Number(m?.[3]));
      if (run === undefined) return json(404, { message: "Not Found" });
      if (typeof body?.status === "string") run.status = body.status;
      if (typeof body?.conclusion === "string") run.conclusion = body.conclusion;
      if (typeof body?.completed_at === "string") run.completedAt = body.completed_at;
      run.output.annotations.push(...(output.annotations ?? []));
      return json(200, { id: run.id, name: run.name, status: run.status });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
    if (m && method === "GET") return json(200, { default_branch: this.defaultBranches.get(`${m[1]}/${m[2]}`.toLowerCase()) ?? "main" });
    // Before the route for a branch, which fits the address of classic protection too.
    m = /^\/repos\/([^/]+)\/([^/]+)\/(rules\/branches\/(.+)|branches\/(.+)\/protection|rulesets\/(\d+))$/.exec(path);
    const guard = m === null ? undefined : this.protections.get(`${m[1]}/${m[2]}`.toLowerCase());
    if (m && guard !== undefined && method === "GET") {
      if (m[4] !== undefined) {
        const rulesets = m[4] === guard.branch ? guard.rulesets : [];
        return json(200, rulesets.flatMap((r) => r.rules.map((rule) => ({ ...rule, ruleset_source_type: "Repository", ruleset_source: `${m?.[1]}/${m?.[2]}`, ruleset_id: r.id }))));
      }
      if (m[5] !== undefined) {
        const documentation_url = "https://docs.github.com/rest/branches/branch-protection#get-branch-protection";
        if (m[5] !== guard.branch || guard.classic === undefined) return json(404, { message: "Branch not protected", documentation_url, status: "404" });
        if (guard.classic === "hidden") return json(404, { message: "Not Found", documentation_url, status: "404" });
        return guard.classic === "forbidden" ? json(403, { message: "Resource not accessible by personal access token" }) : json(200, { required_signatures: { enabled: false }, ...guard.classic });
      }
      const ruleset = guard.rulesets.find((r) => r.id === Number(m?.[6]));
      return ruleset === undefined ? json(404, { message: "Not Found" }) : json(200, { ...ruleset, target: "branch", enforcement: "active" });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/workflows\/ci\.yml\/runs$/.exec(path);
    if (m && method === "GET") {
      const repo = `${m[1]}/${m[2]}`.toLowerCase();
      const query = new URLSearchParams(search);
      const sha = query.get("head_sha");
      const branch = query.get("branch");
      const event = query.get("event");
      const runs = this.ciRuns.filter(
        (r) =>
          r.workflow === undefined &&
          r.repo.toLowerCase() === repo &&
          (sha === null || r.headSha === sha) &&
          (branch === null || (r.pushedTo ?? r.headBranch) === branch) &&
          (event === null || (r.event ?? (r.pushedTo !== undefined ? "push" : "pull_request")) === event),
      );
      // Only a list over the size of a page is put in GitHub's order, newest first.
      if (runs.length > Number(query.get("per_page") ?? 30)) runs.sort((a, b) => b.runNumber - a.runNumber);
      return json(200, {
        total_count: runs.length,
        workflow_runs: runs.slice(0, Number(query.get("per_page") ?? 30)).map((r) => ({
          id: r.id,
          run_number: r.runNumber,
          event: r.event ?? (r.pushedTo !== undefined ? "push" : "pull_request"),
          head_branch: r.pushedTo ?? r.headBranch ?? null,
          status: r.status,
          conclusion: r.conclusion ?? null,
          head_sha: r.headSha,
          run_attempt: r.attempt,
          html_url: `https://github.com/${r.repo}/actions/runs/${r.id}`,
          head_repository: r.headRepo === null ? null : { full_name: r.headRepo ?? r.repo },
        })),
      });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs$/.exec(path);
    if (m && method === "GET") {
      // Pages are honoured, the `head_sha` filter is not: a caller must not rely on it.
      const repo = `${m[1]}/${m[2]}`.toLowerCase();
      const query = new URLSearchParams(search);
      const size = Number(query.get("per_page") ?? 30);
      const page = Number(query.get("page") ?? 1);
      const all = this.ciRuns.filter((r) => r.repo.toLowerCase() === repo);
      query.set("page", String(page + 1));
      const next = `<https://api.github.com${path}?${query.toString()}>; rel="next"`;
      const answer = json(
        200,
        {
          total_count: all.length,
          workflow_runs: all.slice((page - 1) * size, page * size).map((r) => ({
            id: r.id,
            name: r.workflow?.name ?? "CI",
            workflow_id: r.workflow?.id ?? 1,
            run_number: r.runNumber,
            event: r.event ?? "pull_request",
            status: r.status,
            conclusion: r.conclusion ?? null,
            head_sha: r.headSha,
            head_branch: r.headBranch ?? null,
            ...(r.attempt !== null ? { run_attempt: r.attempt } : {}),
            html_url: `https://github.com/${r.repo}/actions/runs/${r.id}`,
            head_repository: r.headRepo === null ? null : { full_name: r.headRepo ?? r.repo },
          })),
        },
        page * size < all.length ? { link: next } : {},
      );
      // The client's paging reads the answer's own address, which a made-up Response lacks.
      Object.defineProperty(answer, "url", { value: `https://api.github.com${path}${search}` });
      return answer;
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)$/.exec(path);
    if (m && method === "GET") {
      const repo = `${m[1]}/${m[2]}`;
      const run = this.ciRuns.find((r) => r.id === Number(m?.[3]) && r.repo.toLowerCase() === repo.toLowerCase());
      if (run === undefined) return json(404, { message: "Not Found" });
      const from = run.headRepo === undefined ? run.repo : run.headRepo;
      return json(200, {
        id: run.id,
        status: run.status,
        head_branch: run.headBranch ?? null,
        head_sha: run.headSha,
        repository: { id: FakeGitHub.repoIdOf(repo), full_name: repo },
        head_repository: from === null ? null : { id: FakeGitHub.repoIdOf(from), full_name: from },
      });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/artifacts$/.exec(path);
    if (m && method === "GET") {
      const query = new URLSearchParams(search);
      const name = query.get("name");
      const size = Number(query.get("per_page") ?? 30);
      const page = Number(query.get("page") ?? 1);
      const all = this.artifacts.filter((a) => a.runId === Number(m?.[3]) && (name === null || a.name === name));
      query.set("page", String(page + 1));
      const next = `<https://api.github.com${path}?${query.toString()}>; rel="next"`;
      const answer = json(
        200,
        { total_count: all.length, artifacts: all.slice((page - 1) * size, page * size).map((a) => ({ id: a.id, name: a.name, size_in_bytes: a.size, expired: a.expired === true })) },
        page * size < all.length ? { link: next } : {},
      );
      // The client's paging reads the answer's own address, which a made-up Response lacks.
      Object.defineProperty(answer, "url", { value: `https://api.github.com${path}${search}` });
      return answer;
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/artifacts\/(\d+)\/zip$/.exec(path);
    if (m && method === "GET") {
      const artifact = this.artifacts.find((a) => a.id === Number(m?.[3]));
      if (artifact === undefined) return json(404, { message: "Not Found" });
      if (artifact.archive !== undefined) return artifact.archive();
      return new Response(null, { status: 302, headers: { location: artifact.location ?? `https://artifacts.example/${artifact.id}?sig=SIGNATURE` } });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/jobs\/(\d+)(\/logs)?$/.exec(path);
    if (m && method === "GET") {
      const repo = `${m[1]}/${m[2]}`.toLowerCase();
      const job = this.jobs.find((j) => j.id === Number(m?.[3]) && j.repo.toLowerCase() === repo);
      if (job === undefined) return json(404, { message: "Not Found" });
      if (m[4] !== undefined) return job.log?.() ?? new Response(null, { status: 302, headers: { location: job.location ?? `https://logs.example/${job.id}?sig=SIGNATURE` } });
      const { id, name, status, conclusion, steps } = job;
      return json(200, { id, name, status, conclusion, steps, run_id: 1, head_sha: job.headSha, html_url: job.htmlUrl === null ? null : `https://github.com/${job.repo}/actions/runs/1/job/${id}` });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/jobs$/.exec(path);
    if (m && method === "GET") {
      const run = this.ciRuns.find((r) => r.id === Number(m?.[3]));
      if (run === undefined) return json(404, { message: "Not Found" });
      const jobs = new URLSearchParams(search).get("filter") === "all" ? [...(run.earlierJobs ?? []), ...run.jobs] : run.jobs;
      return json(200, {
        total_count: jobs.length,
        jobs: jobs.map((j, i) => ({
          id: run.id * 100 + i,
          run_id: run.id,
          run_attempt: run.attempt,
          name: j.name,
          status: j.status,
          conclusion: j.conclusion,
          runner_name: j.runner_name,
          steps: Array.from({ length: j.steps }, (_, n) => ({ name: `step ${n}`, status: "completed", conclusion: "success", number: n + 1 })),
          html_url: `https://github.com/${run.repo}/actions/runs/${run.id}/job/${run.id * 100 + i}`,
        })),
      });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(path);
    if (m && method === "POST") {
      this.reruns.push(Number(m[3]));
      return json(201, {});
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/statuses\/([0-9a-f]{40})$/.exec(path);
    if (m && method === "POST") {
      this.statuses.push({
        repo: `${m[1]}/${m[2]}`,
        sha: m[3] ?? "",
        context: String(body?.context),
        state: String(body?.state),
        ...(typeof body?.description === "string" ? { description: body.description } : {}),
        creator: this.login,
      });
      return json(201, { state: body?.state, context: body?.context });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/branches\/(.+)$/.exec(path);
    if (m && method === "GET") {
      const branch = m[3] ?? "";
      if (this.branches.get(`${m[1]}/${m[2]}`.toLowerCase())?.has(branch) !== true) return json(404, { message: "Branch not found" });
      const sha = this.branchHeads.get(`${m[1]}/${m[2]}`.toLowerCase() + `:${branch}`) ?? "a".repeat(40);
      return json(200, { name: branch, commit: { sha, commit: { tree: { sha: `tree-of-${sha}` } } } });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/git\/(trees|commits|refs)$/.exec(path);
    if (m && method === "POST") return this.gitObject(`${m[1]}/${m[2]}`.toLowerCase(), m[3] ?? "", body ?? {});
    m = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(path);
    if (m && method === "GET") {
      // The state, the order by creation and the pages are honoured, the `head` filter is not: a caller must not rely on it.
      const repo = `${m[1]}/${m[2]}`;
      const query = new URLSearchParams(search);
      const state = query.get("state") ?? "open";
      const sort = query.get("sort") ?? "created";
      if (sort !== "created") return json(422, { message: `fake: no pulls sorted by ${sort}` });
      const up = query.get("direction") === "asc" ? 1 : -1;
      const size = Number(query.get("per_page") ?? 30);
      const page = Number(query.get("page") ?? 1);
      const pulls = this.pulls.filter((p) => `${p.owner}/${p.repo}`.toLowerCase() === repo.toLowerCase() && (state === "all" || (state === "open") === (p.state === "OPEN")));
      const at = (p: FakePull) => Date.parse(p.createdAt ?? this.now);
      pulls.sort((a, b) => up * (at(a) - at(b)));
      query.set("page", String(page + 1));
      const next = `<https://api.github.com${path}?${query.toString()}>; rel="next"`;
      const answer = json(200, pulls.slice((page - 1) * size, page * size).map((p) => this.restPull(p)), page * size < pulls.length ? { link: next } : {});
      // The client's paging reads the answer's own address, which a made-up Response lacks.
      Object.defineProperty(answer, "url", { value: `https://api.github.com${path}${search}` });
      return answer;
    }
    if (m && method === "POST") {
      const [owner = "", repo = ""] = [m[1], m[2]];
      const here = (i: { owner: string; repo: string }) => `${i.owner}/${i.repo}`.toLowerCase() === `${owner}/${repo}`.toLowerCase();
      const number = Math.max(0, ...[...this.issues.values(), ...this.pulls].filter(here).map((i) => i.number)) + 1;
      const text = String(body?.body ?? "");
      const pull = this.addPull(`${owner}/${repo}#${number}`, {
        author: this.viewer,
        isDraft: body?.draft === true,
        headRefName: String(body?.head),
        ...this.headOf(`${owner}/${repo}`.toLowerCase(), String(body?.head)),
        baseRefName: String(body?.base),
        title: String(body?.title),
        body: text,
        closes: [...text.matchAll(/\bCloses ([\w.-]+\/[\w.-]+#\d+)/gi)].map((c) => c[1] ?? ""),
      });
      return json(201, this.restPull(pull));
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/files$/.exec(path);
    if (m && method === "GET") {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${m?.[1]}/${m?.[2]}#${m?.[3]}`.toLowerCase());
      if (pull === undefined) return json(404, { message: "Not Found" });
      return json(200, pull.files);
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(path);
    if (m && method === "POST") {
      const [, owner, repo, number, comment] = m;
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${owner}/${repo}#${number}`.toLowerCase());
      // Only a thread's first comment takes a reply, and only under its own pull request's number.
      const thread = pull?.threads?.find((t) => t.comments?.[0]?.id === comment);
      if (pull === undefined || thread?.comments === undefined) return json(404, { message: "Not Found" });
      const id = String(this.nextCommentId++);
      thread.comments.push({ id, author: this.viewer, body: String(body?.body), at: this.now });
      return json(201, { id: Number(id), html_url: discussionUrl(pull, id) });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(path);
    if (m && (method === "GET" || method === "PATCH")) {
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${m?.[1]}/${m?.[2]}#${m?.[3]}`.toLowerCase());
      if (pull === undefined) return json(404, { message: "Not Found" });
      if (method === "PATCH" && typeof body?.body === "string") pull.body = body.body;
      if (method === "PATCH" && typeof body?.title === "string") pull.title = body.title;
      return json(200, { ...this.restPull(pull), node_id: FakeGitHub.nodeIdOf(pull), body: pull.body, merged: pull.state === "MERGED", labels: (pull.labels ?? []).map((name) => ({ name })) });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(path);
    if (m && method === "POST") {
      const repo = `${m[1]}/${m[2]}`;
      for (const name of (body?.labels as string[]) ?? []) if (!this.labelsOf(repo).has(name)) return json(422, { message: `label ${name} does not exist` });
      const number = Math.max(0, ...[...this.issues.values()].filter((i) => `${i.owner}/${i.repo}`.toLowerCase() === repo.toLowerCase()).map((i) => i.number)) + 1;
      const issue = this.addIssue(`${repo}#${number}`, { title: String(body?.title), body: String(body?.body ?? ""), labels: this.dropNewLabels ? [] : [...((body?.labels as string[]) ?? [])], author: this.viewer });
      this.created += 1;
      return json(201, { id: FakeGitHub.idOf(issue), number, html_url: htmlUrl(issue), labels: issue.labels.map((name) => ({ name })) });
    }
    if (m && method === "GET") {
      // Pull requests are issues too in this list, as on GitHub, with `pull_request` set.
      const repo = `${m[1]}/${m[2]}`.toLowerCase();
      const query = new URLSearchParams(search);
      const creator = query.get("creator");
      const state = query.get("state") ?? "open";
      const since = query.get("since");
      const keep = (item: { repo: string; author: string; open: boolean; updatedAt: string }) =>
        item.repo.toLowerCase() === repo &&
        // An app is asked for as `app/<name>` and answered as `<name>[bot]`.
        (creator === null || item.author.toLowerCase() === creator.toLowerCase().replace(/^app\/(.+)$/, "$1[bot]")) &&
        (state === "all" || (state === "open") === item.open) &&
        (since === null || Date.parse(item.updatedAt) >= Date.parse(since));
      const issues = [...this.issues.values()]
        .filter((i) => keep({ repo: `${i.owner}/${i.repo}`, author: i.author, open: i.state === "OPEN", updatedAt: i.updatedAt }))
        .map((i) => ({ id: FakeGitHub.idOf(i), number: i.number, title: i.title, body: i.body, user: { login: i.author }, created_at: i.createdAt, updated_at: i.updatedAt, html_url: htmlUrl(i) }));
      const pulls = this.pulls
        .filter((p) => keep({ repo: `${p.owner}/${p.repo}`, author: p.author, open: p.state === "OPEN", updatedAt: this.now }))
        .map((p) => ({
          id: p.number + 900_000,
          number: p.number,
          title: p.title,
          body: p.body,
          user: { login: p.author },
          created_at: this.now,
          html_url: `https://github.com/${p.owner}/${p.repo}/pull/${p.number}`,
          pull_request: { url: `https://api.github.com/repos/${p.owner}/${p.repo}/pulls/${p.number}` },
        }));
      return json(200, [...issues, ...pulls]);
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/sub_issues$/.exec(path);
    if (m && method === "POST") {
      const parent = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      const child = [...this.issues.values()].find((i) => FakeGitHub.idOf(i) === body?.sub_issue_id);
      if (parent === undefined || child === undefined) return json(404, { message: "Not Found" });
      if (this.failSubIssue) return json(422, { message: "Validation Failed" });
      if (this.subIssueLimit) {
        return json(422, { message: "Validation Failed", errors: [{ resource: "Issue", code: "custom", message: "Parent issue has reached the maximum number of sub-issues" }] });
      }
      parent.subIssues.push(`${child.owner}/${child.repo}#${child.number}`);
      return json(201, { number: parent.number });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path);
    if (m && method === "PATCH") {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      if (issue === undefined) return json(404, { message: "Not Found" });
      if (body?.state === "closed") issue.state = "CLOSED";
      if (typeof body?.body === "string") this.editBody(`${m[1]}/${m[2]}#${m[3]}`, this.viewer, body.body);
      return json(200, { number: issue.number, state: issue.state.toLowerCase() });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/dependencies\/blocked_by$/.exec(path);
    if (m) {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      if (issue === undefined) return json(404, { message: "Not Found" });
      if (method === "POST") {
        const blocker = [...this.issues.values()].find((i) => FakeGitHub.idOf(i) === body?.issue_id);
        if (blocker === undefined) return json(404, { message: "Not Found" });
        if (this.failAddBlocker !== "lost") {
          if (this.failAddBlocker === "refused") return json(422, { message: "fake: adding a blocker failed" });
          // Stricter than GitHub may be: Klyro reads the links first, so it never sends one that is there.
          if (issue.blockedBy.some((ref) => this.issue(ref) === blocker)) return json(422, { message: "fake: already blocked by it" });
        }
        issue.blockedBy.push(`${blocker.owner}/${blocker.repo}#${blocker.number}`);
        return this.failAddBlocker === "lost" ? json(500, { message: "fake: the answer was lost" }) : json(201, { id: FakeGitHub.idOf(issue) });
      }
      const query = new URLSearchParams(search);
      const size = Number(query.get("per_page") ?? 30);
      const page = Number(query.get("page") ?? 1);
      const all = issue.blockedBy.map((ref) => this.issue(ref));
      query.set("page", String(page + 1));
      const next = `<https://api.github.com${path}?${query}>; rel="next"`;
      return json(200, all.slice((page - 1) * size, page * size).map((i) => ({ id: FakeGitHub.idOf(i), number: i.number })), page * size < all.length ? { link: next } : {});
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path);
    if (m && method === "GET") {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      // A pull request is an issue too on this route, with `pull_request` set.
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === `${m?.[1]}/${m?.[2]}#${m?.[3]}`.toLowerCase());
      if (issue === undefined && pull !== undefined) {
        return json(200, { id: pull.number + 900_000, number: pull.number, title: pull.title, body: pull.body, state: pull.state === "OPEN" ? "open" : "closed", labels: [], pull_request: {} });
      }
      if (issue === undefined) return json(404, { message: "Not Found" });
      return json(200, {
        id: FakeGitHub.idOf(issue),
        html_url: htmlUrl(issue),
        number: issue.number,
        title: issue.title,
        body: issue.body,
        state: issue.state.toLowerCase(),
        labels: issue.labels.map((name) => ({ name })),
      });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(path);
    if (m && method === "POST") {
      const issue = this.issues.get(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
      // GitHub takes a PR's top-level comments on the same route; the fake keeps only the request.
      const [owner, repo, number] = [m[1], m[2], Number(m[3])];
      if (issue === undefined && this.pulls.some((p) => p.owner === owner && p.repo === repo && p.number === number)) {
        const id = this.nextCommentId++;
        return json(201, { id, html_url: `https://github.com/${owner}/${repo}/pull/${number}#issuecomment-${id}` });
      }
      if (issue === undefined) return json(404, { message: "Not Found" });
      const comment = this.addComment(`${m[1]}/${m[2]}#${m[3]}`, String(body?.body), this.viewer);
      return json(201, { id: comment.id, html_url: comment.url });
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(path);
    if (m) {
      const wanted = `${m[1]}/${m[2]}#${m[3]}`.toLowerCase();
      // A pull request is an issue too on this route.
      const pull = this.pulls.find((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase() === wanted);
      if (pull !== undefined) pull.labels ??= [];
      const issue = (pull as (FakePull & { labels: string[] }) | undefined) ?? this.issues.get(wanted);
      if (issue === undefined) return json(404, { message: "Not Found" });
      const asLabels = () => issue.labels.map((name) => ({ name }));
      if (method === "GET") return json(200, asLabels());
      if (method === "POST") {
        if (this.failAddLabels) return json(422, { message: "fake: adding labels failed" });
        // Real GitHub creates a missing label here; the fake is stricter, so a
        // test fails if Klyro forgets to create its labels first.
        for (const name of (body?.labels as string[]) ?? []) {
          if (!this.labelsOf(`${issue.owner}/${issue.repo}`).has(name)) return json(422, { message: `label ${name} does not exist` });
          if (!issue.labels.includes(name)) issue.labels.push(name);
        }
        return json(200, asLabels());
      }
      if (method === "DELETE" && m[4] !== undefined) {
        const before = issue.labels.length;
        issue.labels = issue.labels.filter((name) => name !== m?.[4]);
        return issue.labels.length === before ? json(404, { message: "Label does not exist" }) : json(200, asLabels());
      }
    }
    return json(404, { message: `fake: no route ${method} ${path}` });
  }

  /** A pull request as the REST list and create calls give it, with the ids of its head and base repos. */
  private restPull(p: FakePull): Record<string, unknown> {
    const base = `${p.owner}/${p.repo}`;
    const head = p.headRepo === undefined ? base : p.headRepo;
    return {
      number: p.number,
      html_url: `https://github.com/${base}/pull/${p.number}`,
      state: p.state === "OPEN" ? "open" : "closed",
      title: p.title,
      draft: p.isDraft,
      user: p.authorGone === true ? null : { login: p.author },
      created_at: p.createdAt ?? this.now,
      head: { ref: p.headRefName, sha: p.headRefOid, repo: head === null ? null : { id: FakeGitHub.repoIdOf(head), full_name: head } },
      base: { ref: p.baseRefName, repo: { id: FakeGitHub.repoIdOf(base), full_name: base, ...(p.defaultBranch !== null ? { default_branch: p.defaultBranch } : {}) } },
    };
  }

  /** The commit a made branch is at, with the files of that commit. */
  private headOf(repo: string, branch: string): Partial<Pick<FakePull, "headRefOid" | "files">> {
    const headRefOid = this.branchHeads.get(`${repo}:${branch}`);
    const commit = headRefOid === undefined ? undefined : this.commits.get(headRefOid);
    return { ...(headRefOid !== undefined ? { headRefOid } : {}), ...(commit !== undefined ? { files: commit.files.map(({ path }) => ({ filename: path, status: "modified" })) } : {}) };
  }

  /** Makes a tree, a commit or a branch, as GitHub's git routes do. */
  private gitObject(repo: string, kind: string, body: Record<string, unknown>): Response {
    const made = (this.trees.size + this.commits.size + 1).toString(16).padStart(40, "e");
    if (kind === "trees") {
      if (!/^tree-of-/.test(String(body.base_tree))) return json(422, { message: "fake: base_tree is no tree" });
      this.trees.set(made, body.tree as Array<{ path: string; mode: string; content: string }>);
      return json(201, { sha: made });
    }
    if (kind === "commits") {
      const files = this.trees.get(String(body.tree));
      if (files === undefined) return json(422, { message: "Tree SHA does not exist" });
      this.commits.set(made, { parents: body.parents as string[], message: String(body.message), ...(body.author !== undefined ? { author: body.author } : {}), files });
      return json(201, { sha: made });
    }
    const branch = /^refs\/heads\/(.+)$/.exec(String(body.ref))?.[1];
    if (branch === undefined || !this.commits.has(String(body.sha))) return json(422, { message: "Object does not exist" });
    const there = this.branches.get(repo) ?? new Set<string>();
    if (there.has(branch)) return json(422, { message: "Reference already exists" });
    this.branches.set(repo, there.add(branch));
    this.branchHeads.set(`${repo}:${branch}`, String(body.sha));
    return json(201, { ref: body.ref, object: { sha: body.sha } });
  }

  private labelsOf(repo: string): Set<string> {
    let labels = this.repoLabels.get(repo.toLowerCase());
    if (labels === undefined) {
      labels = new Set();
      this.repoLabels.set(repo.toLowerCase(), labels);
    }
    return labels;
  }
}

function htmlUrl(issue: FakeIssue): string {
  return `https://github.com/${issue.owner}/${issue.repo}/issues/${issue.number}`;
}

/** The link of a review thread's comment. */
function discussionUrl(pull: Pick<FakePull, "owner" | "repo" | "number">, id: string | null): string {
  return `https://github.com/${pull.owner}/${pull.repo}/pull/${pull.number}#discussion_r${id ?? "0"}`;
}

/** A thread's comments; one made with `by` alone has a first comment by that login. */
function threadComments(thread: FakeThread): FakeThreadComment[] {
  if (thread.comments !== undefined) return thread.comments;
  return thread.by === undefined ? [] : [{ id: null, author: thread.by, ...(thread.type !== undefined ? { type: thread.type } : {}), body: "" }];
}

/** One page of 100 of a list after a cursor, as a GraphQL connection. */
function pageAfter<T>(all: readonly T[], after: unknown, node: (item: T) => Record<string, unknown>): Record<string, unknown> {
  const start = after === null || after === undefined ? 0 : Number(String(after).replace("cursor-", ""));
  const end = Math.min(start + 100, all.length);
  return { pageInfo: { hasNextPage: end < all.length, endCursor: end === start ? null : `cursor-${end}` }, nodes: all.slice(start, end).map(node) };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/**
 * The names a KlyroIssueBrief query may use: its variables and types, and
 * fields that exist on GitHub's Query, Repository, Issue, LabelConnection,
 * Label, Actor and UserContentEdit types (checked against GitHub's schema).
 */
const ISSUE_BRIEF_NAMES = new Set([
  "query", "KlyroIssueBrief", "owner", "repo", "number", "String", "Int", "name",
  "viewer", "login", "repository", "issue", "body", "state", "labels", "first", "totalCount", "nodes",
  "author", "lastEditedAt", "editor", "userContentEdits",
]);

/** The names a KlyroBodyHistory query may use, as GitHub's Issue, Actor and UserContentEdit types have them. */
const BODY_HISTORY_NAMES = new Set([
  "query", "KlyroBodyHistory", "owner", "repo", "number", "String", "Int", "name", "viewer", "login", "repository", "issue",
  "body", "createdAt", "lastEditedAt", "author", "__typename", "userContentEdits", "first", "nodes", "editedAt", "deletedAt", "diff", "editor",
]);

/** The names a KlyroLinkedChanges query may use, as GitHub's Issue and PullRequest types have them. */
const LINKED_CHANGES_NAMES = new Set([
  "query", "owner", "repo", "number", "String", "Int", "name", "viewer", "login", "repository", "issue",
  "closedByPullRequestsReferences", "first", "includeClosedPrs", "true", "nodes", "state", "isDraft", "author", "nameWithOwner",
  "url", "mergedAt", "headRefName", "headRefOid", "baseRefName", "defaultBranchRef",
]);

/** The names a KlyroReviewThreads query may use, as GitHub's PullRequest, PullRequestReviewThread and PullRequestReviewComment types have them. */
const REVIEW_THREADS_NAMES = new Set([
  "query", "KlyroReviewThreads", "owner", "repo", "number", "after", "String", "Int", "name",
  "repository", "pullRequest", "state", "reviewThreads", "first", "pageInfo", "hasNextPage", "endCursor", "nodes",
  "id", "isResolved", "isOutdated", "path", "line", "comments", "fullDatabaseId", "author", "__typename", "login", "createdAt", "url", "body",
]);

/** The names a KlyroChangeComments query may use, as GitHub's PullRequest and IssueComment types have them. */
const CHANGE_COMMENTS_NAMES = new Set([
  "query", "KlyroChangeComments", "owner", "repo", "number", "after", "String", "Int", "name",
  "repository", "pullRequest", "state", "comments", "first", "pageInfo", "hasNextPage", "endCursor", "nodes",
  "fullDatabaseId", "author", "__typename", "login", "createdAt", "url", "body", "isMinimized", "lastEditedAt", "editor",
]);

/** The names a KlyroIssueConversation query may use, as GitHub's Issue and IssueComment types have them. */
const ISSUE_CONVERSATION_NAMES = new Set([
  "query", "KlyroIssueConversation", "owner", "repo", "number", "after", "String", "Int", "name",
  "repository", "issue", "title", "body", "state", "comments", "first", "pageInfo", "hasNextPage", "endCursor", "nodes",
  "fullDatabaseId", "author", "__typename", "login", "createdAt", "url", "isMinimized",
]);

/** The names a KlyroChangeReviewTexts query may use, as GitHub's PullRequest and PullRequestReview types have them. */
const CHANGE_REVIEW_TEXTS_NAMES = new Set([
  "query", "KlyroChangeReviewTexts", "owner", "repo", "number", "after", "String", "Int", "name",
  "repository", "pullRequest", "state", "reviews", "first", "pageInfo", "hasNextPage", "endCursor", "nodes",
  "fullDatabaseId", "author", "__typename", "login", "submittedAt", "url", "body", "isMinimized",
]);

/** The names a KlyroResultComment query may use, as GitHub's Issue, IssueCommentConnection and IssueComment types have them. */
const RESULT_COMMENT_NAMES = new Set([
  "query", "KlyroResultComment", "owner", "repo", "number", "String", "Int", "name",
  "viewer", "login", "repository", "issue", "comments", "last", "nodes", "databaseId", "url", "body", "author",
  "lastEditedAt", "editor", "userContentEdits", "first",
]);

/** The names a KlyroChangeVerdicts query may use, as GitHub's PullRequest and PullRequestReview types have them, and its two aliases. */
const CHANGE_VERDICTS_NAMES = new Set([
  "query", "KlyroChangeVerdicts", "owner", "repo", "number", "String", "Int", "name",
  "repository", "pullRequest", "state", "headRefOid", "reviewDecision", "author", "__typename", "login",
  "writers", "everybody", "latestOpinionatedReviews", "first", "writersOnly", "true", "pageInfo", "hasNextPage", "nodes", "id", "commit", "oid",
]);

/** The names a KlyroWaitReview query may use, as GitHub's PullRequest, PullRequestReview and IssueComment types have them. */
const WAIT_REVIEW_NAMES = new Set([
  "query", "KlyroWaitReview", "owner", "repo", "number", "String", "Int", "name",
  "repository", "pullRequest", "state", "headRefOid", "reviewDecision", "author", "login", "commits", "last", "nodes", "commit", "oid",
  "statusCheckRollup", "reviews", "id", "submittedAt", "authorCanPushToRepository", "__typename", "comments", "createdAt", "lastEditedAt",
]);

/** The names a KlyroFindingThreads query may use, as GitHub's PullRequest, PullRequestReviewThread and IssueComment types have them. */
const FINDING_THREADS_NAMES = new Set([
  "query", "KlyroFindingThreads", "owner", "repo", "number", "String", "Int", "name",
  "repository", "pullRequest", "author", "__typename", "login", "headRefOid", "commits", "last", "nodes", "commit", "oid", "committedDate",
  "reviews", "states", "CHANGES_REQUESTED", "submittedAt", "reviewThreads", "first", "id", "path", "line", "comments", "totalCount",
  "body", "createdAt", "editor", "lastEditedAt", "changesOrDismissed", "DISMISSED", "pageInfo", "hasPreviousPage", "viewerCanMergeAsAdmin",
]);

/** How many items a query's `last` asks of a connection. */
function lastOf(query: string, connection: string): number {
  return Number(new RegExp(`\\b${connection}\\(last: (\\d+)`).exec(query)?.[1] ?? 0);
}

/** A review's author as GraphQL gives it; null for a deleted account. */
function reviewAuthor(review: FakePull["reviews"][number]): { __typename: string; login: string } | null {
  return review.by === null ? null : { __typename: review.type ?? "User", login: review.by ?? "reviewer" };
}

/** Every name in a GraphQL document, minus `$`-variables and literal values. */
function graphqlNames(query: string): string[] {
  return [...query.replace(/\$\w+/g, "").matchAll(/[A-Za-z_]\w*/g)].map((m) => m[0]).filter((n) => !/^\d/.test(n));
}
