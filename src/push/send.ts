import type { Clock } from "../clock.js";
import { hasUnsafeChar } from "../text.js";
import { AppleSender } from "./apple.js";
import { type AppleEnvironment, type PushCredentials, PUSH_SETUP, type Stored } from "./credentials.js";
import { GoogleSender } from "./google.js";
import { type PushPhone, type PushPhoneStore, samePhone } from "./phones.js";
import { MINUTE, type Outcome, type PushNetwork } from "./transport.js";

/**
 * Sends one push to one registered phone (SPEC "Push notifications"),
 * straight to Apple or Google with the owner's keys. A push holds a title and
 * an id, nothing else, and goes only to a phone that counts, which is asked
 * again right before each request that carries it.
 *
 * No result, error or report made here holds an address, a token, a key or any
 * text of an answer but a code from a fixed list.
 */

export interface Push {
  /** 1 to 200 characters without one that `hasUnsafeChar` finds. */
  readonly title: string;
  /** 1 to 64 letters, digits, `_` and `-`. */
  readonly id: string;
  /** The most `send` may wait between its tries in all. */
  readonly maxWaitMs: number;
}

export type PushResult =
  /** Apple or Google accepted it, which does not say that it arrived. */
  | { readonly state: "delivered" }
  /** The phone does not count, or no longer. */
  | { readonly state: "gone" }
  /** The address is dead; its record is removed. */
  | { readonly state: "dropped" }
  /** No key that can be used is set for the phone; `text` names the command that sets it. */
  | { readonly state: "no-key"; readonly text: string }
  | { readonly state: "refused"; readonly code: string }
  | { readonly state: "failed"; readonly reason: string }
  /** The next wait is longer than what is left of `maxWaitMs`. */
  | { readonly state: "later"; readonly waitMs: number; readonly reason: string };

/** The title or the id breaks its rule. Nothing was read or sent. */
export class InvalidPushError extends Error {
  constructor(rule: string) {
    super(`${rule}; nothing was sent`);
    this.name = "InvalidPushError";
  }
}

export interface PushSenderDeps {
  readonly phones: Pick<PushPhoneStore, "counting" | "drop">;
  readonly signInOn: () => Promise<boolean>;
  /** Asked once per `send`. */
  readonly credentials: () => Promise<PushCredentials>;
  readonly clock: Clock;
  readonly network: PushNetwork;
  /** Where a dead address that could not be removed is told of, in one line. */
  readonly report: (line: string) => void;
}

const MAX_TRIES = 5;
const MAX_TITLE = 200;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Half of a surrogate pair: with the flag `u`, a whole pair is one character of another kind. */
const LONE_SURROGATE = /\p{Surrogate}/u;

type Try = () => Promise<Outcome>;

export class PushSender {
  private readonly apple: AppleSender;
  private readonly google: GoogleSender;

  constructor(private readonly deps: PushSenderDeps) {
    this.apple = new AppleSender(deps.clock, deps.network);
    this.google = new GoogleSender(deps.clock, deps.network);
  }

  /** Sends `push` to `phone`, a record `counting` gave. It rejects when the phones, the clients or the keys cannot be read, with that reader's error. */
  async send(phone: PushPhone, push: Push): Promise<PushResult> {
    checkPush(push);
    if (!(await this.counts(phone))) return { state: "gone" };
    const once = this.tryOf(phone, await this.deps.credentials(), push);
    if (typeof once === "string") return { state: "no-key", text: once };
    let last = 0;
    let waited = 0;
    for (let tries = 1; ; tries += 1) {
      const outcome = await once();
      if (outcome.state === "dropped") await this.drop(phone);
      if (outcome.state !== "wait") return outcome;
      const { reason } = outcome;
      if (tries === MAX_TRIES) return { state: "failed", reason };
      const waitMs = Math.max(outcome.ms, 2 * last);
      if (!(waited + waitMs <= push.maxWaitMs)) return { state: "later", waitMs, reason };
      await this.deps.clock.sleep(waitMs);
      waited += waitMs;
      last = waitMs;
    }
  }

  /** What sends the push once, or why no key can. */
  private tryOf(phone: PushPhone, credentials: PushCredentials, push: Push): Try | string {
    const counts = () => this.counts(phone);
    if (phone.platform === "ios") {
      const key = usable(credentials.apple[phone.environment], phone.environment);
      return typeof key === "string" ? key : () => this.apple.once(phone, key, push, counts);
    }
    const key = usable(credentials.google, "google");
    return typeof key === "string" ? key : () => this.google.once(phone, key, push, counts);
  }

  private async counts(phone: PushPhone): Promise<boolean> {
    const read = await this.deps.phones.counting(this.deps.signInOn);
    if ("unreadable" in read) throw read.unreadable;
    return read.phones.some((p) => samePhone(p, phone));
  }

  private async drop(phone: PushPhone): Promise<void> {
    try {
      await this.deps.phones.drop(phone);
    } catch (error) {
      this.deps.report(`a phone's dead address for push notifications could not be removed; the next push to it tries again: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
}

function checkPush({ title, id }: Push): void {
  if (title.length < 1 || title.length > MAX_TITLE || hasUnsafeChar(title) || LONE_SURROGATE.test(title)) {
    throw new InvalidPushError(`a push's title must be 1 to ${MAX_TITLE} characters, with no control or invisible character and no half of a surrogate pair`);
  }
  if (!ID.test(id)) throw new InvalidPushError("a push's id must be 1 to 64 letters, digits, `_` and `-`");
}

/** The stored key, or a text that names the command that sets it. */
function usable<T>(stored: Stored<T>, which: AppleEnvironment | "google"): T | string {
  if (stored.state === "set") return stored;
  return stored.state === "problem" ? stored.message : `no key is set for it; set one with \`${PUSH_SETUP[which]}\``;
}

/** Klyro makes a new JWT for Apple after a refusal at the earliest then. */
const REFUSED_MS = 20 * MINUTE;

/** How long the result asks to wait before the next try; undefined when there is none. A phone that is gone may have registered again by the next pass, which else ends it. */
export function waitAfter(result: PushResult): number | undefined {
  if (result.state === "later") return result.waitMs;
  if (result.state === "refused") return REFUSED_MS;
  return result.state === "gone" ? 0 : undefined;
}

/** Why a push ended without being accepted, in fixed words; undefined when nothing went wrong. */
export function endText(result: PushResult): string | undefined {
  switch (result.state) {
    case "delivered":
    case "gone":
      return undefined;
    case "dropped":
      return "the phone's address is dead";
    case "no-key":
      return result.text;
    case "refused":
      return `the key was refused (${result.code})`;
    case "failed":
    case "later":
      return result.reason;
  }
}
