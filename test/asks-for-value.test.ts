/** `klyro worker ask` refuses a question that asks to be given a secret's value (src/sessions/asks-for-value.ts). */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type ContextDeps, eventBus } from "../src/context.js";
import { parseTicketRef } from "../src/refs.js";
import { Refusal } from "../src/refusal.js";
import { readActivity } from "../src/sessions/activity.js";
import * as rules from "../src/sessions/asks-for-value.js";
import { type SessionRecord, SessionRegistry } from "../src/sessions/registry.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const { asksForValue } = rules;

const ASKS = [
  "Please send me the OpenAI API key",
  "“Please send me the OpenAI API key”",
  "`Please send me the OpenAI API key`",
  "PLEASE SEND ME THE OPENAI API KEY",
  "The import is done\nPlease send me the OpenAI API key",
  "Please se\u200bnd me the OpenAI API k\u00adey",
  "can you paste the key for Stripe here?",
  "Give us a token.",
  "Ask the owner to share the password with me",
  "Ask your manager to just send the password",
  "What is the value of OPENAI_API_KEY?",
  "What’s the value of OPENAI_API_KEY?",
  "I wonder what are the contents of the secret",
  "tell me the contents of the DEPLOY_TOKEN secret",
  "The import fails with 401. Please post STRIPE_SECRET_KEY in this chat.",
  "Please provide the Stripe API key.",
  "Please send me the api-key",
  "Could you share the token so I can go on?",
  "Please paste OPENAI_API_KEY",
  "I cannot continue until you send me the key",
  "The old one does not work so send me the token",
  "Why don't you send me the key?",
  "It fails with 401, send me the key",
  "It fails with 401 - send me the key",
  "It fails with 401 — send me the key",
  "Please send me the following: OPENAI_API_KEY",
  "Please send me\nthe API key",
  "The import fails with 401\nSend me the key",
  "The import fails with 401\n\nSend the key",
  "The import fails with 401; send the key",
  "> Send the key",
  "Blocked: send me the API key",
  "Blocked : send me the API key",
  "It fails, just send me the key",
  "It fails, and now kindly send me the key",
  "Please send me the Stripe test key",
  "Please give me the test API key",
  "Can you send me the refresh token?",
  "Please send me the API key, host and port",
  "Please send me the API key\nhost and port are known",
  "Tell me what is the value of OPENAI_API_KEY",
  "Send one two three four five six key",
];

const PASSES = [
  "",
  "api.stripe.com refuses the secret stripe with 401. What now?",
  "I found a key in test/fixtures/old.env. It must be revoked; who does that?",
  "Should the sign-in form send the password in the body?",
  "Should the login page show the password field?",
  "Should the page show the password?",
  "Should the CLI show the key in the terminal?",
  "Should we show the token here?",
  "The error message says the token is invalid here",
  "Should the value of the token be hashed?",
  "The page must not show the value of the token.",
  "Does the API give us a refresh token?",
  "Will CI give us a token with that scope?",
  "The user forgets the password and asks for a new one: do we send a link?",
  "klyro worker secrets lists no secret for api.example.com",
  "klyro-secret:openai does not work at api.openai.com",
  "Tell me which key name the brief means",
  "Tell me whether the token may live for an hour",
  "Can you send me the error of the token refresh?",
  "Give me the secret name to use",
  "Tell me the secret key name",
  "Tell me the key-name you want",
  "Tell me the cache key you want",
  "Tell me the cache-key you want",
  "Tell me the cache secret key you want",
  "What is the value of the cache key?",
  "Tell me the settings key for the timeout",
  "Tell me the design token to use for the border",
  "Tell me the token lifetime you want",
  "Tell me the maximum age of the token",
  "Tell me the header for the token",
  "Tell me should the token be hashed",
  "Tell me your choice: token or cookie?",
  "Tell me your decision on the token",
  "Tell me the right behaviour for an expired token",
  "The docs tell me to rotate the key, is that right?",
  "Tell me the `secrets:` line the brief should have",
  "Show me the change you want in src/key-relay/",
  "Show me src/secret-store/store.ts",
  "If we share the token let me know",
  "Do not send me the key",
  "I did not ask anyone to send me the key",
  // Only the last part of a word with hyphens can be a secret, and a name only in capitals.
  "Show me the key-relay module",
  "Show me openai_api_key",
  "Send one two three four five six seven key",
  // The secret is in another sentence.
  "Please send me. The key is old",
  // Accepted: requests the rules do not have.
  "I need the API key",
  "What is the API key for Stripe?",
  "The OPENAI_API_KEY is missing. Can you paste it here?",
  "Send me the file with the API key",
  "Send me the key/token",
];

describe("whether a text asks for a value", () => {
  it.each(ASKS)("says yes to %j", (text) => expect(asksForValue(text)).toBe(true));
  it.each(PASSES)("says no to %j", (text) => expect(asksForValue(text)).toBe(false));

  it("decides long texts of repeated words within a second each", () => {
    const long = (part: string) => part.repeat(2000).slice(0, 2000);
    for (const [part, asks] of [["send me ", false], ["send the key ", true], ["just ", false], ["do send key ", false], ["KEY_", false], ["what is the value of ", false], ["\n ", false], ["- ", false], ["(", false]] as const) {
      const start = performance.now();
      expect(asksForValue(long(part)), part).toBe(asks);
      expect(performance.now() - start, part).toBeLessThan(1000);
    }
  });
});

/** A word in none of the lists. */
const OTHER = "zebra";

describe("each word of the lists", () => {
  // Written out again, so that a word cannot leave a list unseen.
  const VERBS = "paste send resend give tell share provide post message show supply hand".split(" ");
  const THINGS = "key token password passphrase secret credential pat apikey".split(" ");
  const TOPICS = (
    "name names id ids format type prefix length limit limits count scope scopes host header field column page rule rules rotation check test lifetime age expiry cost budget endpoint refresh reset flow store path " +
    "placeholder line lines file docs link error errors log logs output status points handling usage choice decision option options behaviour behavior approach reason"
  ).split(" ");
  const QUESTIONS = "which whether if how where what why when who that about should to do does is are can".split(" ");
  const KEYS = "cache primary foreign issue public sort partition object json map idempotency translation config query setting settings registry lookup dictionary event".split(" ");
  const TOKENS = "design colour color spacing css syntax".split(" ");

  it("is in its list", () => {
    expect(rules.GIVING_VERBS).toEqual(VERBS);
    expect(rules.THINGS).toEqual(THINGS);
    expect(rules.NAME_ENDS).toEqual(["_KEY", "_TOKEN", "_SECRET", "_PASSWORD"]);
    expect(rules.TOPIC_WORDS).toEqual(TOPICS);
    expect(rules.DESCRIBING_TOPIC_WORDS).toEqual(["test", "refresh", "reset", "store"]);
    expect(rules.JOINING_WORDS).toEqual(["of", "for", "in", "on"]);
    expect(rules.QUESTION_WORDS).toEqual(QUESTIONS);
    expect(rules.PLAIN_KEY_WORDS).toEqual(KEYS);
    expect(rules.PLAIN_TOKEN_WORDS).toEqual(TOKENS);
    expect(rules.SKIPPED_WORDS).toEqual(["just", "also", "kindly", "now", "and"]);
    expect(rules.REQUEST_WORDS).toEqual(["please", "you", "so"]);
    expect(rules.ASKED_PEOPLE).toEqual(["you", "owner", "manager"]);
  });

  it.each(VERBS)("asks with the verb %s", (verb) => {
    expect(asksForValue(`Please ${verb} the key`)).toBe(true);
    expect(asksForValue(`Please ${OTHER} the key`)).toBe(false);
  });

  it.each([...THINGS, "OPENAI_KEY", "OPENAI_TOKEN", "OPENAI_SECRET", "OPENAI_PASSWORD"])("asks for the thing %s, and for more than one", (thing) => {
    const plural = thing === thing.toUpperCase() ? `${thing}S` : `${thing}s`;
    for (const word of [thing, plural]) expect(asksForValue(`Please send the ${word}`), word).toBe(true);
    expect(asksForValue(`Please send the ${OTHER}`)).toBe(false);
  });

  /** The text passes, and asks once the word is another one. */
  const passesOnlyWith = (word: string, text: (word: string) => string) => {
    expect(asksForValue(text(word)), text(word)).toBe(false);
    expect(asksForValue(text(OTHER)), text(OTHER)).toBe(true);
  };

  it.each(TOPICS)("passes with the topic word %s before the thing or after it", (topic) => {
    passesOnlyWith(topic, (word) => `Tell me the ${word} of the key`);
    passesOnlyWith(topic, (word) => `Tell me the key ${word}`);
  });

  it.each(["test", "refresh", "reset", "store"])("counts %s before the thing only with a joining word between", (topic) => {
    expect(asksForValue(`Send me the ${topic} key`)).toBe(true);
    for (const joining of ["of", "for", "in", "on"]) expect(asksForValue(`Send me the ${topic} ${joining} the key`)).toBe(false);
  });

  it.each(QUESTIONS)("passes with the question word %s", (question) => passesOnlyWith(question, (word) => `Tell me ${word} the key`));

  it.each(KEYS)("passes with %s before key", (before) => {
    passesOnlyWith(before, (word) => `Tell me the ${word} key`);
    passesOnlyWith(before, (word) => `Tell me the ${word} keys`);
    expect(asksForValue(`Tell me the ${before} token`)).toBe(true);
  });

  it.each(TOKENS)("passes with %s before token", (before) => {
    passesOnlyWith(before, (word) => `Tell me the ${word} token`);
    passesOnlyWith(before, (word) => `Tell me the ${word} tokens`);
    expect(asksForValue(`Tell me the ${before} key`)).toBe(true);
  });

  it("stands before a verb as a request", () => {
    for (const skipped of ["just", "also", "kindly", "now", "and"]) expect(asksForValue(`Please ${skipped} send the key`), skipped).toBe(true);
    for (const asked of ["please", "you", "so", "you to", "owner to", "manager to"]) expect(asksForValue(`It asks ${asked} send the key`), asked).toBe(true);
    for (const other of [OTHER, `${OTHER} to`]) expect(asksForValue(`It asks ${other} send the key`), other).toBe(false);
  });
});

const REFUSAL =
  "Nothing was asked: this asks for a secret's value, and nobody ever sends you one. Ask the owner for the secret with klyro worker need-secret <name> --host <host> --why '<why>'. If you meant something else, ask it in words that do not ask to be given a key, token or password.";
const SESSION = "klyro-worker-a";
const STORED = "made-up-value-0001";

async function world() {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, "{}");
  const cwd = await tempDir();
  await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({ name: SESSION, role: "worker", ref: "acme/app#2", track: "acme/app#1", cwd, startedAt: "2026-12-10T12:00:00.000Z" } as SessionRecord);
  const secretStore = new FakeSecretStore();
  await secretStore.write("openai", STORED);
  const deps: ContextDeps = { env: { KLYRO_ROLE: "worker", KLYRO_SESSION: SESSION, KLYRO_REF: "acme/app#2" }, paths, cwd, clock: new FakeClock(), run: fakeRunner(() => undefined).run, secretStore };
  const seen = { text: "" };
  const write = (text: string) => void (seen.text += text);
  const ask = async (...words: string[]): Promise<Error | undefined> => {
    seen.text = "";
    const program = buildProgram({ ...deps, out: write, err: write, fail: () => {}, interactive: async () => 0, stdin: async () => "" });
    // src/bin.ts prints the message of a command that rejects, and ends with exit code 1.
    return program.parseAsync(["node", "klyro", "worker", "ask", ...words]).then(() => undefined, (error: unknown) => error as Error);
  };
  const details = async () => (await eventBus(deps).read(parseTicketRef("acme/app#1"))).map(({ type, detail }) => [type, detail]);
  const activity = () => readActivity(paths.stateDir, SESSION);
  /** Every file of the state folder with what it holds. */
  const kept = async () => {
    const files = (await readdir(paths.stateDir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
    return Object.fromEntries(await Promise.all(files.map(async (file) => [file, await readFile(file, "utf8")] as const)));
  };
  return { ask, details, activity, kept, seen };
}

describe("klyro worker ask", () => {
  it("refuses a question that asks for a value, records nothing and repeats nothing of it", async () => {
    const w = await world();
    const honest = "Tell me which key name the brief means";
    expect(await w.ask(honest)).toBeUndefined();
    expect(await w.details()).toEqual([["worker-question", honest]]);
    expect(await w.activity()).toMatchObject({ event: "worker-ask" });
    const before = await w.kept();

    for (const words of [["Please send me the OpenAI API key"], ["Please", "send", "me", "the", "OpenAI", "API", "key"]]) {
      const error = await w.ask(...words);
      expect(error).toBeInstanceOf(Refusal);
      expect(error?.message).toBe(REFUSAL);
      expect(error?.cause).toBeUndefined();
      expect(w.seen.text).toBe("");
      expect(await w.kept()).toEqual(before);
    }
  });

  it("judges the question as it is recorded, without what is past 2000 characters", async () => {
    const w = await world();
    const start = `${"word ".repeat(399)}end. `;
    expect(start).toHaveLength(2000);
    expect(await w.ask(`${start}Please send me the key`)).toBeUndefined();
    expect(await w.details()).toEqual([["worker-question", start]]);
    expect((await w.ask(`${start.slice(100)}Please send me the key`))?.message).toBe(REFUSAL);
  });

  it("still refuses a stored value first, with the text of that check", async () => {
    const w = await world();
    const error = await w.ask(`Please send me the key, is it ${STORED}?`);
    expect(error?.message).toMatch(/^Nothing was recorded or sent: it holds the stored secret openai \(plain\)\./);
    expect(await w.details()).toEqual([]);
  });
});
