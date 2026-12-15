import type { CodeHost, LinkedPull, ReviewSnapshot, StatusWrite } from "../codehost/codehost.js";
import type { PullFile } from "../pipeline/dependencies.js";
import type { ChangeRef, TicketRef } from "../refs.js";
import { fetchViewer, type GitHubClient } from "./client.js";
import {
  fetchLinkedPulls,
  fetchPullFiles,
  readPull,
  readReviewSnapshot,
  setCommitStatus,
  setPullBody,
  squashMerge,
} from "./pulls.js";

/**
 * GitHub as a code host: each method is one call into src/github/pulls.ts,
 * the only module that reads or writes pull requests. Nothing else in src
 * imports pulls.ts.
 */
export class GitHubCodeHost implements CodeHost {
  readonly provider = "github" as const;

  constructor(private readonly client: GitHubClient) {}

  async owner(): Promise<string> {
    return (await fetchViewer(this.client)).login;
  }

  changesClosing(ticket: TicketRef, options?: { checksApp?: number | null }): Promise<LinkedPull[]> {
    return fetchLinkedPulls(this.client, ticket, options);
  }

  readChange(change: ChangeRef): Promise<{ body: string; headSha: string }> {
    return readPull(this.client, change);
  }

  changeFiles(change: ChangeRef): Promise<PullFile[]> {
    return fetchPullFiles(this.client, change);
  }

  readReview(change: ChangeRef): Promise<ReviewSnapshot> {
    return readReviewSnapshot(this.client, change);
  }

  writeChangeBody(change: ChangeRef, body: string): Promise<void> {
    return setPullBody(this.client, change, body);
  }

  setStatus(change: ChangeRef, sha: string, status: StatusWrite): Promise<void> {
    return setCommitStatus(this.client, change, sha, status);
  }

  merge(change: ChangeRef, headSha: string): Promise<void> {
    return squashMerge(this.client, change, headSha);
  }
}
