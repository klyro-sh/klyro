import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createPrivateKey, type KeyObject } from "node:crypto";
import { z } from "zod";
import { isNotFound } from "../fsutil.js";
import { InvalidRequest } from "../refusal.js";
import { isSecretValue, MAX_SECRET_LENGTH, type SecretStore } from "../secret-store/store.js";

/**
 * The owner's own keys for Apple's and Google's push services (SPEC "Push
 * notifications"): the checks of the file each comes in, the value the secret
 * store keeps of it, and `readPushCredentials`, the one reader of those
 * values. `src/push/send.ts` sends with them.
 *
 * No error made here holds a key, a line of the file, its path or anything
 * else that was typed.
 */

export const APPLE_ENVIRONMENTS = ["production", "sandbox"] as const;
export type AppleEnvironment = (typeof APPLE_ENVIRONMENTS)[number];

/** The name of each value in the secret store. */
export const PUSH_SECRETS = {
  production: "klyro-push-apple-production",
  sandbox: "klyro-push-apple-sandbox",
  google: "klyro-push-google",
} as const satisfies Record<AppleEnvironment | "google", string>;

/** The command that sets each, with a placeholder for what the owner gives. */
export const PUSH_SETUP = {
  production: "klyro push setup apple <file.p8> --key-id <id> --team-id <id> --environment production",
  sandbox: "klyro push setup apple <file.p8> --key-id <id> --team-id <id> --environment sandbox",
  google: "klyro push setup google <service-account.json>",
} as const satisfies Record<AppleEnvironment | "google", string>;

/** The bundle id of Klyro's own app. */
export const DEFAULT_TOPIC = "sh.klyro.app";

/** The largest file `setup` reads. */
const MAX_FILE_BYTES = 16 * 1024;

/** What may be shown of an Apple key. */
export interface ApplePublic {
  readonly keyId: string;
  readonly teamId: string;
  readonly topic: string;
}

/** What may be shown of a Google key. */
export interface GooglePublic {
  readonly projectId: string;
  readonly clientEmail: string;
}

export interface AppleCredential extends ApplePublic {
  readonly key: KeyObject;
}

export interface GoogleCredential extends GooglePublic {
  readonly privateKeyId: string;
  readonly key: KeyObject;
}

/** One stored key: none, one that can be used, or a value that cannot, with a fixed text. */
export type Stored<T> = { readonly state: "none" } | ({ readonly state: "set" } & T) | { readonly state: "problem"; readonly message: string };

export interface PushCredentials {
  readonly apple: Readonly<Record<AppleEnvironment, Stored<AppleCredential>>>;
  readonly google: Stored<GoogleCredential>;
}

/** The rule of one text field, and what a refusal says of it. */
interface FieldRule {
  readonly fits: (value: string) => boolean;
  readonly rule: string;
}

const matches = (pattern: RegExp, max = Infinity) => (value: string) => value.length <= max && pattern.test(value);
const APPLE_ID = matches(/^[A-Z0-9]{10}$/);

const APPLE_FIELDS = {
  keyId: { fits: APPLE_ID, rule: "the key id (--key-id) must be 10 characters, capital letters and digits" },
  teamId: { fits: APPLE_ID, rule: "the team id (--team-id) must be 10 characters, capital letters and digits" },
  topic: {
    fits: matches(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/, 255),
    rule: "the topic (--topic) must be the app's bundle id: at most 255 letters, digits, hyphens and dots, with at least one dot, and none at either end or beside another",
  },
} as const satisfies Record<keyof ApplePublic, FieldRule>;

const GOOGLE_FIELDS = {
  projectId: {
    fits: matches(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    rule: "`project_id` in the file must be 6 to 30 lowercase letters, digits and hyphens, start with a letter and not end with a hyphen",
  },
  clientEmail: {
    fits: matches(/^[a-z0-9.-]+@[a-z0-9.-]+\.gserviceaccount\.com$/, 254),
    rule: "`client_email` in the file must be a service account's address, at most 254 lowercase letters, digits, hyphens and dots with one @, and end in .gserviceaccount.com",
  },
  privateKeyId: { fits: matches(/^[A-Za-z0-9]{1,128}$/), rule: "`private_key_id` in the file must be 1 to 128 letters and digits" },
} as const satisfies Record<string, FieldRule>;

/** What a private key must be, and what a refusal says when it is not. */
interface KeyRule {
  readonly fits: (key: KeyObject) => boolean;
  /** For a text that is not exactly one PKCS#8 private key in PEM. */
  readonly form: string;
  readonly passphrase: string;
  readonly kind: string;
}

const APPLE_KEY: KeyRule = {
  fits: (key) => key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1",
  form: "the file must hold exactly one private key in PEM form (PKCS#8), as in the .p8 file from Apple, and nothing beside it",
  passphrase: "the key in the file must have no passphrase",
  kind: "the key in the file must be on the curve P-256",
};

const GOOGLE_KEY: KeyRule = {
  // An rsa-pss key has a type of its own.
  fits: (key) => {
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    return key.asymmetricKeyType === "rsa" && bits >= 2048 && bits <= 4096;
  },
  form: "`private_key` in the file must be exactly one private key in PEM form (PKCS#8), with nothing beside it",
  passphrase: "`private_key` in the file must have no passphrase",
  kind: "`private_key` in the file must be an RSA key (not RSA-PSS) of 2048 to 4096 bits",
};

/** The line that opens or closes a PEM block, for a pattern. Written in one piece with what is between, scanners take the pattern for a key. */
const frame = (edge: "BEGIN" | "END", label: string): string => `-----${edge} ${label}-----`;
/** One PKCS#8 block and nothing else but white space around it. */
const ONE_KEY = new RegExp(String.raw`^\s*${frame("BEGIN", "PRIVATE KEY")}\r?\n[A-Za-z0-9+/=\r\n]+${frame("END", "PRIVATE KEY")}\s*$`);
const ONE_ENCRYPTED_KEY = new RegExp(String.raw`^\s*${frame("BEGIN", "ENCRYPTED PRIVATE KEY")}`);

const refusal = (rule: string) => new InvalidRequest(`${rule}; nothing was stored`);

/** The key in `pem`, once it is what `rule` asks for. */
function privateKey(pem: string, rule: KeyRule): KeyObject {
  if (ONE_ENCRYPTED_KEY.test(pem)) throw refusal(rule.passphrase);
  if (!ONE_KEY.test(pem)) throw refusal(rule.form);
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    // The error's own text is not passed on: it comes from what reads the key.
    throw refusal(rule.form);
  }
  if (!rule.fits(key)) throw refusal(rule.kind);
  return key;
}

function checkFields<K extends string>(rules: Readonly<Record<K, FieldRule>>, values: Readonly<Record<K, unknown>>): void {
  for (const name of Object.keys(rules) as K[]) {
    const value = values[name];
    if (typeof value !== "string" || !rules[name].fits(value)) throw refusal(rules[name].rule);
  }
}

/** The Apple key in the text of a `.p8` file, with what the owner typed beside it. */
export function appleCredential(text: string, typed: { readonly [K in keyof ApplePublic]: string | undefined }): AppleCredential {
  checkFields(APPLE_FIELDS, typed);
  const { keyId, teamId, topic } = typed as ApplePublic;
  return { keyId, teamId, topic, key: privateKey(text, APPLE_KEY) };
}

/** The Google key in the text of a service account file. Any other field is ignored, `token_uri` too: a file never chooses where Klyro sends a request. */
export function googleCredential(text: string): GoogleCredential {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw refusal("the file must be the JSON file of a Google service account");
  const file = json as Readonly<Record<string, unknown>>;
  if (file.type !== "service_account") throw refusal("`type` in the file must be `service_account`");
  const fields = { projectId: file.project_id, clientEmail: file.client_email, privateKeyId: file.private_key_id };
  checkFields(GOOGLE_FIELDS, fields);
  if (typeof file.private_key !== "string") throw refusal(GOOGLE_KEY.form);
  return { ...(fields as { projectId: string; clientEmail: string; privateKeyId: string }), key: privateKey(file.private_key, GOOGLE_KEY) };
}

/** The key as the store keeps it: exported again, never the file's own text. */
const exported = (key: KeyObject): string => key.export({ type: "pkcs8", format: "pem" }).toString();

export const appleValue = ({ keyId, teamId, topic, key }: AppleCredential): string => storedValue({ version: 1, keyId, teamId, topic, privateKey: exported(key) });

export const googleValue = ({ projectId, clientEmail, privateKeyId, key }: GoogleCredential): string =>
  storedValue({ version: 1, projectId, clientEmail, privateKeyId, privateKey: exported(key) });

/** One line of JSON the secret store takes. */
export function storedValue(fields: Readonly<Record<string, string | number>>): string {
  const value = JSON.stringify(fields);
  if (!isSecretValue(value)) throw refusal(`the key with its fields must fit in the ${MAX_SECRET_LENGTH} characters the secret store takes`);
  return value;
}

const storedField = ({ fits }: FieldRule) => z.string().refine(fits);
const appleStored = z.strictObject({
  version: z.literal(1),
  keyId: storedField(APPLE_FIELDS.keyId),
  teamId: storedField(APPLE_FIELDS.teamId),
  topic: storedField(APPLE_FIELDS.topic),
  privateKey: z.string(),
});
const googleStored = z.strictObject({
  version: z.literal(1),
  projectId: storedField(GOOGLE_FIELDS.projectId),
  clientEmail: storedField(GOOGLE_FIELDS.clientEmail),
  privateKeyId: storedField(GOOGLE_FIELDS.privateKeyId),
  privateKey: z.string(),
});

/** A stored value checked again in full. Whatever is wrong with it, the text is the same one and repeats nothing of it. */
function stored<S extends { privateKey: string }, T extends { key: KeyObject }>(
  value: string | undefined,
  schema: z.ZodType<S>,
  rule: KeyRule,
  setAgain: string,
  credential: (fields: S, key: KeyObject) => T,
): Stored<T> {
  if (value === undefined) return { state: "none" };
  try {
    const fields = schema.parse(JSON.parse(value));
    return { state: "set", ...credential(fields, privateKey(fields.privateKey, rule)) };
  } catch {
    return { state: "problem", message: `the stored key cannot be used; set it again with \`${setAgain}\`` };
  }
}

/**
 * The three keys, for all that uses or shows one. When the store itself cannot
 * be read, this rejects with the store's own error: nobody can then say
 * whether a key is set.
 */
export async function readPushCredentials(store: Pick<SecretStore, "readAll">): Promise<PushCredentials> {
  const values = await store.readAll();
  const apple = (environment: AppleEnvironment) =>
    stored(
      values.get(PUSH_SECRETS[environment]),
      appleStored,
      APPLE_KEY,
      PUSH_SETUP[environment],
      ({ keyId, teamId, topic }, key): AppleCredential => ({ keyId, teamId, topic, key }),
    );
  return {
    apple: { production: apple("production"), sandbox: apple("sandbox") },
    google: stored(
      values.get(PUSH_SECRETS.google),
      googleStored,
      GOOGLE_KEY,
      PUSH_SETUP.google,
      ({ projectId, clientEmail, privateKeyId }, key): GoogleCredential => ({ projectId, clientEmail, privateKeyId, key }),
    ),
  };
}

/** The text of the file the owner named; a link to it is followed. The file is only read. */
export async function readCredentialFile(path: string): Promise<string> {
  let handle;
  try {
    // Without O_NONBLOCK a named pipe would hold the command until something writes to it.
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch (error) {
    // The error's own text names the path.
    throw refusal(isNotFound(error) ? "the file does not exist" : "the file cannot be opened");
  }
  try {
    if (!(await handle.stat()).isFile()) throw refusal("the file must be a regular file, not a folder, a pipe or a device");
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_FILE_BYTES) throw refusal("the file must be at most 16 KiB");
    return buffer.toString("utf8", 0, length);
  } catch (error) {
    if (error instanceof InvalidRequest) throw error;
    throw refusal("the file cannot be read");
  } finally {
    await handle.close();
  }
}
