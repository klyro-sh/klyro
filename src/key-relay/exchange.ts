import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import { Refused } from "./body.js";
import { errorType, type Provider } from "./providers.js";

/** How the requests of one relay ended (`RelayCounts` in relay.ts). */
export interface Tally {
  requests: number;
  refused: number;
  failed: number;
}

/**
 * One request with the right token and its answer. It moves one way: from
 * `checking`, over `sent` once the provider is asked, to `over`. Only `finish`
 * makes the last step, and only once, so a request is counted at most once.
 */
export class Exchange {
  private state: "checking" | "sent" | "over" = "checking";
  private upstream: ClientRequest | undefined;

  constructor(
    private readonly response: ServerResponse,
    private readonly provider: Provider,
    private readonly tally: Tally,
  ) {}

  get over(): boolean {
    return this.state === "over";
  }

  /** Asks the provider, and gives its answer once the head of it is there. */
  send(start: () => ClientRequest, body: Buffer): Promise<IncomingMessage> {
    this.state = "sent";
    return new Promise((resolve, reject) => {
      const upstream = start();
      this.upstream = upstream;
      upstream.on("response", resolve);
      upstream.on("error", reject);
      upstream.on("close", () => reject(new Error("the provider closed the connection")));
      upstream.end(body);
    });
  }

  /** Answers with a whole body: the relay's refusal, or a failure of the provider. */
  answer(status: number, body: string, headers: Record<string, string> = {}): void {
    this.finish(this.state === "sent" ? "failed" : "refused");
    this.response.writeHead(status, { "content-type": "application/json", ...headers, "content-length": Buffer.byteLength(body), connection: "close" });
    this.response.end(body);
  }

  /** Answers in the relay's own words, in the provider's form of an error. */
  answerOwn(status: number, message: string, headers: Record<string, string> = {}): void {
    this.answer(status, JSON.stringify(this.provider.error(errorType(status), message)), { ...headers, "content-type": "application/json" });
  }

  /** Ends the request with the relay's own answer, or by a cut once an answer has begun. */
  end(error: unknown): void {
    if (this.response.headersSent) {
      // Counted now and not at the response's close, which can come after the program has seen the cut.
      this.closed();
      this.response.destroy();
    } else if (this.over || this.response.destroyed) return;
    else if (error instanceof Refused) this.answerOwn(error.status, error.message);
    else if (this.state === "sent") this.answerOwn(502, "The key relay got no complete answer from the provider");
    else this.answerOwn(400, "The key relay could not read the request");
  }

  /** The answer has ended or is cut: one that was sent on and did not end whole has failed. */
  closed(): void {
    this.finish(this.state === "sent" && !this.response.writableFinished ? "failed" : undefined);
  }

  private finish(as: "refused" | "failed" | undefined): void {
    if (!this.over && as !== undefined) this.tally[as]++;
    this.state = "over";
    this.upstream?.destroy();
  }
}
