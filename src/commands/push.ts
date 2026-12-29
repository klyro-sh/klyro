import { resolve } from "node:path";
import type { Command, CommanderError } from "commander";
import { type ContextDeps, countingPhones, pushSender, secretStore } from "../context.js";
import { PUSH_OWNER_ONLY, refuseInSession } from "../owner-only.js";
import {
  APPLE_ENVIRONMENTS,
  type AppleEnvironment,
  type ApplePublic,
  appleCredential,
  appleValue,
  DEFAULT_TOPIC,
  googleCredential,
  type GooglePublic,
  googleValue,
  type PushCredentials,
  PUSH_SECRETS,
  readCredentialFile,
  readPushCredentials,
  type Stored,
} from "../push/credentials.js";
import type { PushPhone } from "../push/phones.js";
import type { PushResult } from "../push/send.js";
import { InvalidRequest } from "../refusal.js";
import { safeText } from "../text.js";
import { duration } from "../web/shared.js";
import { PUSH_PLATFORM_WORDS } from "../web/shared-push.js";
import { errLine } from "./io.js";

export interface PushIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly fail: () => void;
}

/** In place of commander's own usage errors, which quote what was typed: it may be a key. */
export const PUSH_USAGE =
  "klyro push does not know an argument, option or subcommand given, or one is missing; what was typed is not repeated here, since it may be a key. Give the file that holds the key, never the key itself. `klyro push --help` lists the commands.";

const ENVIRONMENT_RULE = "--environment must be production, sandbox or both; nothing was changed";
const FILE_LEFT =
  "The file still holds the key in the clear, and Klyro does not need it any more: move it to a safe place, such as a password manager, or delete it.";
const APPLE_ONCE = "Apple offers a key for download only once.";

/** `klyro push …`: the owner's own keys for Apple's and Google's push services. No session runs it, and no output or error holds a key, the file's path or a wrong argument. */
export function registerPushCommands(program: Command, deps: ContextDeps, io: PushIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const readFile = (file: string) => readCredentialFile(resolve(deps.cwd ?? process.cwd(), file));

  // The commands below take both settings over from the group.
  const push = program
    .command("push")
    .description("Keep your own Apple and Google keys for push notifications to your phones, and send a test push")
    .configureOutput({ outputError: () => {} })
    .exitOverride(refuseUsage);
  const setup = push.command("setup").description("Check a key and keep it in the secret store, in the place of the one before");

  setup
    .command("apple")
    .description("Set the Apple push key (APNs), from the .p8 file you downloaded")
    .argument("<file.p8>", "the file with the key")
    .option("--key-id <id>", "the key's id, 10 characters")
    .option("--team-id <id>", "your team's id, 10 characters")
    .option("--environment <name>", "what the key is for: production, sandbox or both")
    .option("--topic <bundle id>", "the app's bundle id", DEFAULT_TOPIC)
    .action(async (file: string, options: { keyId?: string; teamId?: string; environment?: string; topic: string }) => {
      refuseInSession(deps.env, PUSH_OWNER_ONLY);
      const environments = chosenEnvironments(options.environment);
      const credential = appleCredential(await readFile(file), { keyId: options.keyId, teamId: options.teamId, topic: options.topic });
      const value = appleValue(credential);
      const store = secretStore(deps);
      await eachEnvironment(
        environments,
        async (environment) => {
          const { replaced } = await store.write(PUSH_SECRETS[environment], value);
          print(`The Apple ${environment} key is ${replaced ? "replaced" : "set"}: ${appleText(credential)}.`);
          return replaced;
        },
        () => "the new Apple key is stored for production, and was not stored for sandbox; a sandbox key set before is still there",
      );
      print(`${FILE_LEFT} ${APPLE_ONCE}`);
    });

  setup
    .command("google")
    .description("Set the Google push key (FCM), from the JSON file of a service account")
    .argument("<service-account.json>", "the file with the key")
    .action(async (file: string) => {
      refuseInSession(deps.env, PUSH_OWNER_ONLY);
      const credential = googleCredential(await readFile(file));
      const { replaced } = await secretStore(deps).write(PUSH_SECRETS.google, googleValue(credential));
      print(`The Google key is ${replaced ? "replaced" : "set"}: ${googleText(credential)}.`);
      print(FILE_LEFT);
    });

  push
    .command("status")
    .description("Say which push keys are set, with their public parts; a key is never shown")
    .option("--json", "print it as JSON")
    .action(async (options: { json?: boolean }) => {
      refuseInSession(deps.env, PUSH_OWNER_ONLY);
      const { apple, google } = await readPushCredentials(secretStore(deps));
      const entries = [apple.production, apple.sandbox, google];
      if (options.json === true) {
        const shown = { apple: { production: shownAs(apple.production, applePublic), sandbox: shownAs(apple.sandbox, applePublic) }, google: shownAs(google, googlePublic) };
        print(JSON.stringify(shown, null, 2));
      } else if (entries.every(({ state }) => state === "none")) {
        print("No push key is set. `klyro push setup apple` and `klyro push setup google` set one.");
      } else {
        print(`Apple production: ${lineOf(apple.production, appleText)}`);
        print(`Apple sandbox: ${lineOf(apple.sandbox, appleText)}`);
        print(`Google: ${lineOf(google, googleText)}`);
      }
      if (entries.some(({ state }) => state === "problem")) io.fail();
    });

  const remove = push.command("remove").description("Remove a push key from the secret store");

  remove
    .command("apple")
    .description("Remove the Apple push key of one environment, or of both")
    .option("--environment <name>", "production, sandbox or both", "both")
    .action(async (options: { environment: string }) => {
      refuseInSession(deps.env, PUSH_OWNER_ONLY);
      const environments = chosenEnvironments(options.environment);
      const store = secretStore(deps);
      await eachEnvironment(
        environments,
        async (environment) => {
          const removed = await store.delete(PUSH_SECRETS[environment]);
          print(removed ? `The Apple ${environment} key is removed.` : `No Apple ${environment} key is set.`);
          return removed;
        },
        (removed) => `${removed ? "the Apple production key is removed" : "no Apple production key was set"}, and the sandbox key was not removed`,
      );
    });

  remove
    .command("google")
    .description("Remove the Google push key")
    .action(async () => {
      refuseInSession(deps.env, PUSH_OWNER_ONLY);
      const removed = await secretStore(deps).delete(PUSH_SECRETS.google);
      print(removed ? "The Google key is removed." : "No Google key is set.");
    });

  push
    .command("test")
    .description("Send a test push to each of the app's registered phones, and say whether Apple or Google accepted it")
    .action(async () => {
      refuseInSession(deps.env, PUSH_OWNER_ONLY);
      const read = await countingPhones(deps);
      if ("unreadable" in read) throw read.unreadable;
      const { phones } = read;
      if (phones.length === 0) {
        print("No phone is registered for push notifications, or sign-in is off (identity.signIn). Sign in to the mobile app and allow its notifications.");
        return io.fail();
      }
      // Read once, however many phones there are.
      let kept: Promise<PushCredentials> | undefined;
      const sender = pushSender(deps, { credentials: () => (kept ??= readPushCredentials(secretStore(deps))), report: errLine(io) });
      const results = await Promise.allSettled(phones.map((phone) => sender.send(phone, TEST_PUSH)));
      for (const [i, phone] of phones.entries()) {
        const result = results[i] as PromiseSettledResult<PushResult>;
        const text = result.status === "fulfilled" ? resultText(phone, result.value) : `not sent: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`;
        print(`${phoneText(phone)}: ${safeText(text)}`);
      }
      if (results.some((r) => r.status === "rejected" || r.value.state !== "delivered")) io.fail();
    });
}

const TEST_PUSH = { title: "Klyro test push", id: "test", maxWaitMs: 0 };

const phoneText = (phone: PushPhone): string =>
  `${PUSH_PLATFORM_WORDS[phone.platform]}${phone.platform === "ios" ? ` (${phone.environment})` : ""}, registered ${phone.registeredAt}`;

/** Codes a wrong clock gives too, since each JWT holds the time it was made. */
const CLOCK_CODES: readonly string[] = ["invalid_grant", "ExpiredProviderToken"];

/** What came of a test push, in the owner's words. */
function resultText(phone: PushPhone, result: PushResult): string {
  const service = phone.platform === "ios" ? "Apple" : "Google";
  switch (result.state) {
    case "delivered":
      return `${service} accepted the push, which does not say that it arrived`;
    case "gone":
      return "not sent: the phone does not count any more, since its app lost its access or registered again, or sign-in was turned off";
    case "dropped":
      return `not sent: ${service} says that the phone's address is dead, so Klyro forgets it; the app has to register the phone again`;
    case "no-key":
      return `not sent: ${result.text}`;
    case "refused":
      return `not sent: ${service} refused your key (${result.code})${CLOCK_CODES.includes(result.code) ? "; a wrong clock on this machine gives the same answer, so check it first" : ""}`;
    case "failed":
      return `not sent: ${result.reason}${result.reason === "BadDeviceToken" ? "; the phone's address may be of Apple's other environment, and then the app has to register it again" : ""}`;
    case "later":
      return `not accepted: ${result.reason}; try again in ${result.waitMs < 60_000 ? `${Math.ceil(result.waitMs / 1000)} seconds` : duration(Math.ceil(result.waitMs / 60_000) * 60_000)}`;
  }
}

function chosenEnvironments(given: string | undefined): readonly AppleEnvironment[] {
  if (given === "both") return APPLE_ENVIRONMENTS;
  const one = APPLE_ENVIRONMENTS.find((environment) => environment === given);
  if (one === undefined) throw new InvalidRequest(ENVIRONMENT_RULE);
  return [one];
}

/**
 * Runs `change` for each environment, production first. When the second one
 * fails, the error says with `half`, which gets the first one's result, what
 * was done, then the store's own text.
 */
async function eachEnvironment(environments: readonly AppleEnvironment[], change: (environment: AppleEnvironment) => Promise<boolean>, half: (first: boolean) => string): Promise<void> {
  let first: boolean | undefined;
  for (const environment of environments) {
    try {
      const result = await change(environment);
      first ??= result;
    } catch (error) {
      if (first === undefined) throw error;
      // Not a refusal: production was changed, so the activity log has a line for it.
      throw new Error(`${half(first)}. Run the command again. The secret store says: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// Only the fields named here are ever printed.
const applePublic = ({ keyId, teamId, topic }: ApplePublic): ApplePublic => ({ keyId, teamId, topic });
const googlePublic = ({ projectId, clientEmail }: GooglePublic): GooglePublic => ({ projectId, clientEmail });
const appleText = ({ keyId, teamId, topic }: ApplePublic): string => `key id ${keyId}, team id ${teamId}, topic ${topic}`;
const googleText = ({ projectId, clientEmail }: GooglePublic): string => `project ${projectId}, service account ${clientEmail}`;

function shownAs<T, P>(entry: Stored<T>, publicParts: (credential: T) => P): Stored<P> {
  return entry.state === "set" ? { state: "set", ...publicParts(entry) } : entry;
}

function lineOf<T>(entry: Stored<T>, text: (credential: T) => string): string {
  if (entry.state === "none") return "not set";
  return entry.state === "set" ? `set, ${text(entry)}` : `problem: ${entry.message}`;
}

/** Ends a usage error with PUSH_USAGE. Asked-for help, and the help of a command without its subcommand, end as usual. */
function refuseUsage(error: CommanderError): void {
  if (error.exitCode === 0 || error.code === "commander.help") return;
  throw new InvalidRequest(PUSH_USAGE);
}
