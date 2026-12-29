import { sign } from "node:crypto";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { AppleCredential, AppleEnvironment } from "./credentials.js";
import type { PushPhone } from "./phones.js";
import { type Answer, answerJson, knownCode, type Outcome, postHttp2, PUSH_HOSTS, type PushNetwork, waitAtLeast } from "./transport.js";

/**
 * One push to one iPhone, through Apple's push service (APNs), with a JWT
 * signed by the owner's key. JWTs are only in this sender's memory.
 */

const MINUTE = 60_000;
/** Apple takes a JWT for an hour. */
const JWT_MS = 50 * MINUTE;
/** Apple refuses a key that signs a new JWT more often than this. */
const NEW_JWT_MS = 20 * MINUTE;
/** How long Apple keeps a push for a phone it cannot reach. */
const KEPT_SECONDS = 24 * 60 * 60;

const CODES: ReadonlySet<string> = new Set([
  "Unregistered", "ExpiredToken", "BadDeviceToken", "DeviceTokenNotForTopic", "InvalidProviderToken", "ExpiredProviderToken", "MissingProviderToken", "Forbidden",
  "BadEnvironmentKeyIdInToken", "UnrelatedKeyIdInToken", "BadTopic", "TopicDisallowed", "TooManyRequests", "TooManyProviderTokenUpdates", "PayloadTooLarge",
]);
const answerSchema = z.object({ reason: z.string() });

/** One JWT, with all it was made with. The topic is not in it, so another topic keeps it. */
interface Jwt {
  readonly environment: AppleEnvironment;
  readonly credential: AppleCredential;
  readonly text: string;
  readonly madeAt: number;
  /** The code Apple refused it with. It is then no longer used, and says when the next may be made. */
  refused?: string;
}

export class AppleSender {
  private jwts: Jwt[] = [];

  constructor(
    private readonly clock: Clock,
    private readonly network: PushNetwork,
  ) {}

  /** One try. `counts` is asked right before the push goes out. */
  async once(phone: PushPhone & { platform: "ios" }, credential: AppleCredential, push: { readonly title: string; readonly id: string }, counts: () => Promise<boolean>): Promise<Outcome> {
    const jwt = this.jwt(phone.environment, credential);
    if (jwt.refused !== undefined) return { state: "refused", code: jwt.refused };
    if (!(await counts())) return { state: "gone" };
    const reply = await postHttp2(this.network, {
      host: PUSH_HOSTS[phone.environment],
      path: `/3/device/${phone.token}`,
      headers: {
        authorization: `bearer ${jwt.text}`,
        "apns-topic": credential.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(this.clock.now() / 1000) + KEPT_SECONDS),
        "apns-collapse-id": push.id,
      },
      body: JSON.stringify({ aps: { alert: { title: push.title } }, id: push.id }),
    });
    if ("lost" in reply) return waitAtLeast(10_000, reply.lost);
    const outcome = judge(reply);
    if (reply.status === 403 && outcome.state === "refused") jwt.refused = outcome.code;
    return outcome;
  }

  /** The JWT to use now, a new one when none is left. One that was refused is given as long as no new one may be made. */
  private jwt(environment: AppleEnvironment, credential: AppleCredential): Jwt {
    const now = this.clock.now();
    // One made later than now says that the clock was set back, and nothing about its age.
    this.jwts = this.jwts.filter(({ madeAt, refused }) => madeAt <= now && now - madeAt < (refused === undefined ? JWT_MS : NEW_JWT_MS));
    const kept = this.jwts.find((j) => j.environment === environment && madeWith(j.credential, credential));
    if (kept !== undefined) return kept;
    const made: Jwt = { environment, credential, text: signedJwt(credential, now), madeAt: now };
    this.jwts.push(made);
    return made;
  }
}

const madeWith = (a: AppleCredential, b: AppleCredential): boolean => a.keyId === b.keyId && a.teamId === b.teamId && a.key.equals(b.key);

const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

function signedJwt({ keyId, teamId, key }: AppleCredential, now: number): string {
  const text = `${part({ alg: "ES256", kid: keyId })}.${part({ iss: teamId, iat: Math.floor(now / 1000) })}`;
  return `${text}.${sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

function judge(answer: Answer): Outcome {
  const { status } = answer;
  if (status >= 200 && status < 300) return { state: "delivered" };
  const code = knownCode(answerSchema.safeParse(answerJson(answer)).data?.reason, CODES, answer);
  if (status === 410 && (code === "Unregistered" || code === "ExpiredToken")) return { state: "dropped" };
  if (status === 403 || (status === 400 && (code === "BadTopic" || code === "TopicDisallowed"))) return { state: "refused", code };
  if (status === 429) return waitAtLeast(code === "TooManyProviderTokenUpdates" ? 20 * MINUTE : MINUTE, code, answer);
  if (status >= 500) return waitAtLeast(15 * MINUTE, code, answer);
  return { state: "failed", reason: code };
}
