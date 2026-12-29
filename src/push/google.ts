import { createSign } from "node:crypto";
import { z } from "zod";
import type { Clock } from "../clock.js";
import type { GoogleCredential } from "./credentials.js";
import type { PushPhone } from "./phones.js";
import { type Answer, answerJson, knownCode, type Outcome, postHttps, PUSH_HOSTS, type PushNetwork, waitAtLeast } from "./transport.js";

/**
 * One push to one Android phone, through Firebase Cloud Messaging (FCM), with
 * an access token Google gives for an assertion signed by the owner's key.
 * Access tokens are only in this sender's memory.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TOKEN_PATH = "/token";

const FCM_CODES = ["UNREGISTERED", "INVALID_ARGUMENT", "SENDER_ID_MISMATCH", "QUOTA_EXCEEDED", "UNAVAILABLE", "INTERNAL", "THIRD_PARTY_AUTH_ERROR"] as const;
const CODES: ReadonlySet<string> = new Set(FCM_CODES);
const STATUSES: ReadonlySet<string> = new Set([...FCM_CODES, "UNAUTHENTICATED", "PERMISSION_DENIED", "NOT_FOUND", "RESOURCE_EXHAUSTED"]);
const TOKEN_CODES: ReadonlySet<string> = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "invalid_scope", "disabled_client"]);

const errorSchema = z.object({ error: z.object({ status: z.string().optional().catch(undefined), details: z.array(z.unknown()).catch([]) }) });
const fcmErrorSchema = z.object({ "@type": z.string().endsWith("google.firebase.fcm.v1.FcmError"), errorCode: z.string() });
const tokenErrorSchema = z.object({ error: z.string() });
/** A token that lasts no longer than the 5 minutes it is given up early is of no use. */
const tokenSchema = z.object({ access_token: z.string().regex(/^[\x21-\x7e]{1,4096}$/), expires_in: z.number().int().gt(300) });

/** One access token, with the credential of the assertion it was given for. The project is not in it. */
interface AccessToken {
  readonly credential: GoogleCredential;
  readonly text: string;
  readonly madeAt: number;
  readonly until: number;
}

export class GoogleSender {
  private tokens: AccessToken[] = [];
  /** The token requests under way, which sends at the same time share. */
  private asking: { readonly credential: GoogleCredential; readonly answer: Promise<AccessToken | Outcome> }[] = [];

  constructor(
    private readonly clock: Clock,
    private readonly network: PushNetwork,
  ) {}

  /** One try, the request for an access token included. `counts` is asked right before the push goes out. */
  async once(phone: PushPhone & { platform: "android" }, credential: GoogleCredential, push: { readonly title: string; readonly id: string }, counts: () => Promise<boolean>): Promise<Outcome> {
    const token = await this.token(credential);
    if ("state" in token) return token;
    if (!(await counts())) return { state: "gone" };
    const reply = await postHttps(this.network, {
      host: PUSH_HOSTS.google,
      path: `/v1/projects/${encodeURIComponent(credential.projectId)}/messages:send`,
      headers: { authorization: `Bearer ${token.text}`, "content-type": "application/json" },
      body: JSON.stringify({ message: { token: phone.token, notification: { title: push.title }, data: { id: push.id }, android: { ttl: "86400s" } } }),
    });
    if ("lost" in reply) return waitAtLeast(10_000, reply.lost);
    if (reply.status === 401) this.tokens = this.tokens.filter((t) => t !== token);
    return judge(reply);
  }

  private async token(credential: GoogleCredential): Promise<AccessToken | Outcome> {
    const now = this.clock.now();
    // One made later than now says that the clock was set back, and nothing about its age.
    this.tokens = this.tokens.filter(({ madeAt, until }) => madeAt <= now && now < until);
    const kept = this.tokens.find((t) => madeWith(t.credential, credential));
    if (kept !== undefined) return kept;
    const shared = this.asking.find((a) => madeWith(a.credential, credential));
    if (shared !== undefined) return shared.answer;
    const asked = {
      credential,
      answer: this.ask(credential, now).finally(() => {
        this.asking = this.asking.filter((a) => a !== asked);
      }),
    };
    this.asking.push(asked);
    return asked.answer;
  }

  private async ask(credential: GoogleCredential, now: number): Promise<AccessToken | Outcome> {
    const reply = await postHttps(this.network, {
      host: PUSH_HOSTS.googleTokens,
      path: TOKEN_PATH,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(credential, now) }).toString(),
    });
    if ("lost" in reply) return waitAtLeast(10_000, reply.lost);
    const { status } = reply;
    if (status < 200 || status >= 300) {
      const code = knownCode(tokenErrorSchema.safeParse(answerJson(reply)).data?.error, TOKEN_CODES, reply);
      if (status === 400 || status === 401 || status === 403) return { state: "refused", code };
      return retried(reply, code);
    }
    const given = tokenSchema.safeParse(answerJson(reply)).data;
    if (given === undefined) return waitAtLeast(10_000, "Google's answer held no access token that can be used", reply);
    const token = { credential, text: given.access_token, madeAt: now, until: now + Math.min(given.expires_in * 1000 - 5 * MINUTE, HOUR) };
    this.tokens.push(token);
    return token;
  }
}

const madeWith = (a: GoogleCredential, b: GoogleCredential): boolean => a.privateKeyId === b.privateKeyId && a.clientEmail === b.clientEmail && a.key.equals(b.key);

const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The JWT that asks for an access token which can only send pushes. */
function assertion({ clientEmail, privateKeyId, key }: GoogleCredential, now: number): string {
  const iat = Math.floor(now / 1000);
  const claims = { iss: clientEmail, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: `https://${PUSH_HOSTS.googleTokens}${TOKEN_PATH}`, iat, exp: iat + HOUR / 1000 };
  const text = `${part({ alg: "RS256", typ: "JWT", kid: privateKeyId })}.${part(claims)}`;
  return `${text}.${createSign("RSA-SHA256").update(text).sign(key, "base64url")}`;
}

function judge(answer: Answer): Outcome {
  const { status } = answer;
  if (status >= 200 && status < 300) return { state: "delivered" };
  const code = pushCode(answer);
  if (status === 404 && code === "UNREGISTERED") return { state: "dropped" };
  if (status === 401 || status === 403) return { state: "refused", code };
  return retried(answer, code);
}

/** What both of Google's services answer the same way: too many requests, a fault of theirs, or an answer no retry changes. */
function retried(answer: Answer, code: string): Outcome {
  if (answer.status === 429) return waitAtLeast(MINUTE, code, answer);
  if (answer.status >= 500) return waitAtLeast(10_000, code, answer);
  return { state: "failed", reason: code };
}

/** FCM's own code where the answer has one, else the status Google's APIs share. */
function pushCode(answer: Answer): string {
  const error = errorSchema.safeParse(answerJson(answer)).data?.error;
  for (const detail of error?.details ?? []) {
    const own = fcmErrorSchema.safeParse(detail).data;
    if (own !== undefined) return knownCode(own.errorCode, CODES, answer);
  }
  return knownCode(error?.status, STATUSES, answer);
}
