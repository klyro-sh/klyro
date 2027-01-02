import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { finished } from "node:stream/promises";
import type { After } from "../clock.js";
import { Refused } from "./body.js";
import { errorType, type Provider } from "./providers.js";
import type { Estimate, Tokens, UsageReader } from "./usage.js";

/** How the requests of one relay ended (`RelayCounts` in relay.ts). */
export interface Tally {
  requests: number;
  refused: number;
  failed: number;
}

/** How a session counts the tokens of one request. Without it, nothing is counted. */
export interface Metering {
  readonly usage: UsageReader;
  readonly estimate: Estimate;
  /** Called once, when the provider's answer has ended or was closed. */
  readonly add: (tokens: Tokens) => void;
}

/** From sending a request until the relay stops waiting for the end of its answer, in a session. */
const ANSWER_MS = 20 * 60_000;
/** How long bytes may wait for a program that takes none, in a session. */
const STALL_MS = 30_000;
/** What waits for the program at once, so that a slow one that still takes bytes is not cut. */
const PIECE_BYTES = 16 * 1024;

/**
 * The provider's side of a request. It moves one way and can skip steps:
 * - `idle`: the provider is not asked yet.
 * - `asked`: the request is sent, and no connection is known to stand.
 * - `reached`: in a session the connection stood, or a 2xx answer came. The provider can have
 *   got the request, so in a session its tokens count.
 * - `failed`: it answered with a status outside 2xx, which costs nothing.
 * - `ended`: nothing is open there. Only `settle` makes this step, and nothing leaves it.
 */
type Upstream = "idle" | "asked" | "reached" | "failed" | "ended";

/**
 * One request with the right token and its answer. The program's side moves one
 * way: from `checking`, over `sent` once the provider is asked, to `over`. Only
 * `finish` makes the last step, and only once, so a request is counted at most
 * once. The provider's side (`Upstream`) ends once, in `settle`: together with the
 * program's, but in a session a side that is `reached` stays open until the
 * provider's answer has ended or is closed.
 * `free` is called once: by `leave` or by `settle`, whichever comes last.
 */
export class Exchange {
  private state: "checking" | "sent" | "over" = "checking";
  private upstream: ClientRequest | undefined;
  private metering: Metering | undefined;
  private side: Upstream = "idle";
  /** The program's connection has closed. */
  private gone = false;
  private cancel = (): void => {};

  constructor(
    private readonly response: ServerResponse,
    private readonly provider: Provider,
    private readonly tally: Tally,
    private readonly after: After,
    /** Called once, when both sides have ended. */
    private readonly free: () => void,
  ) {}

  get over(): boolean {
    return this.state === "over";
  }

  /** Asks the provider, and gives its answer once the head of it is there. */
  send(start: () => ClientRequest, body: Buffer, metering?: Metering): Promise<IncomingMessage> {
    this.state = "sent";
    this.side = "asked";
    this.metering = metering;
    return new Promise((resolve, reject) => {
      const upstream = start();
      this.upstream = upstream;
      if (metering !== undefined) {
        this.cancel = this.after(ANSWER_MS, () => this.settle());
        upstream.on("socket", (socket: Socket) => socket.once("encrypted" in socket ? "secureConnect" : "connect", () => this.reach("reached")));
      }
      upstream.on("response", (reply) => {
        this.reach(reply.statusCode! >= 200 && reply.statusCode! < 300 ? "reached" : "failed");
        if (this.over && !this.readsOn) this.settle();
        resolve(reply);
      });
      upstream.on("error", reject);
      upstream.on("close", () => reject(new Error("the provider closed the connection")));
      upstream.end(body);
    });
  }

  /**
   * Passes a 2xx answer on, and rejects when the provider breaks off. Without the
   * program it goes on only where `readsOn` says so.
   */
  async passOn(reply: IncomingMessage, headers: Record<string, string>): Promise<void> {
    if (this.over && !this.readsOn) return;
    if (!this.over) {
      this.response.writeHead(reply.statusCode!, { ...headers, connection: "close" });
      this.response.flushHeaders();
    }
    if (this.metering !== undefined) return await this.passOnCounted(reply, this.metering.usage);
    // Not a pipeline: when the provider breaks off, that would cut the program before `end` has counted it.
    reply.pipe(this.response);
    await finished(reply);
  }

  /** Passes the body on in a session and reads its counts, to its end also when the program has gone. */
  private async passOnCounted(reply: IncomingMessage, usage: UsageReader): Promise<void> {
    for await (const chunk of reply as AsyncIterable<Buffer>) {
      usage.read(chunk);
      for (let at = 0; at < chunk.length && !this.over; at += PIECE_BYTES) await this.give(chunk.subarray(at, at + PIECE_BYTES));
    }
    usage.end();
    // Before the program can see the end, so that its next request meets the new sums.
    this.settle();
    if (!this.over) this.response.end();
  }

  /** Writes to the program, and resolves once it took the bytes or is gone. */
  private give(bytes: Buffer): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        cancel();
        this.response.off("close", done);
        resolve();
      };
      const cancel = this.after(STALL_MS, () => this.end(new Error("the program takes no bytes")));
      this.response.once("close", done);
      this.response.write(bytes, done);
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

  /** The program's connection has closed. */
  leave(): void {
    this.closed();
    this.gone = true;
    if (!this.open) this.free();
  }

  /** Ends the provider's side: closes what is still open there and, in a session, adds the tokens. */
  settle(): void {
    if (!this.open) return;
    const { metering } = this;
    if (metering !== undefined && this.readsOn) metering.add(metering.usage.tokens(metering.estimate));
    this.side = "ended";
    this.cancel();
    this.upstream?.destroy();
    if (this.gone) this.free();
  }

  /** Ends both sides at once, when the relay closes: what the connections still do counts nothing more. */
  stop(): void {
    this.settle();
    this.closed();
  }

  /** Whether the provider was asked and its side has not ended. */
  private get open(): boolean {
    return this.side !== "idle" && this.side !== "ended";
  }

  /** What is known of the provider now. An event that comes after the end changes nothing. */
  private reach(side: "reached" | "failed"): void {
    if (this.open) this.side = side;
  }

  /** Whether the provider's answer is read to its end without the program, because it costs tokens. */
  private get readsOn(): boolean {
    return this.metering !== undefined && this.side === "reached";
  }

  /** The answer has ended or is cut: one that was sent on and did not end whole has failed. */
  private closed(): void {
    this.finish(this.state === "sent" && !this.response.writableFinished ? "failed" : undefined);
  }

  private finish(as: "refused" | "failed" | undefined): void {
    if (!this.over && as !== undefined) this.tally[as]++;
    this.state = "over";
    if (!this.readsOn) this.settle();
  }
}
