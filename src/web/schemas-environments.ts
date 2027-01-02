import { z } from "zod";
import { commandParts } from "../environments/model.js";
import type { EnvironmentChallenge, EnvironmentsView, SignedChange, SignedContent, UnsignedChange } from "../environments/service.js";
import type { Assert, Matches } from "./schema-checks.js";
import { webauthnOptionsSchema } from "./schemas.js";

/**
 * Bodies and answers of the environment routes, which only the localhost page
 * serves. The bodies check the shape alone: the rules on names, hosts, headers,
 * prefixes, variables, programs and arguments run in the service, whose refusals repeat no field.
 */

/** Longer than any field a rule allows, so that a rule and not this says what is wrong. */
const text = z.string().max(300);
/** The same for a program and a fixed argument. */
const longText = z.string().max(1200);
const target = z.enum(["track", "repo"]);
const at = z.string().max(40);

const secretFields = {
  kind: z.literal("secret"),
  environment: text,
  secret: text,
  hosts: z.array(text).max(100),
  wildcard: z.boolean(),
  header: text,
  prefix: text,
  variable: text,
};
const commandBody = commandParts(text, longText);
const commandFields = {
  kind: z.literal("command"),
  environment: text,
  command: text,
  program: commandBody.program,
  args: commandBody.args.max(100),
  variables: commandBody.variables.max(100),
};
const bindFields = { kind: z.literal("bind"), target, name: text, environment: text };
const unbindFields = { kind: z.literal("unbind"), target: z.literal("track"), name: text };

const signedChange = z
  .discriminatedUnion("kind", [z.strictObject(secretFields), z.strictObject(commandFields), z.strictObject(bindFields), z.strictObject(unbindFields)])
  .meta({ id: "EnvironmentSignedChange", description: "A change that needs the passkey: a secret's entry, a broker command, a binding, or the removal of a track's binding while a repo has an environment" });

const signedContent = z
  .discriminatedUnion("kind", [
    z.strictObject({ ...secretFields, at }),
    z.strictObject({ ...commandFields, at }),
    z.strictObject({ ...bindFields, at }),
    z.strictObject({ ...unbindFields, environment: text.nullable().describe("What the track is bound to now; null for none on purpose"), at }),
  ])
  .meta({ id: "EnvironmentSignedContent", description: "Exactly what the passkey signs, in the form it is stored in" });

const unsignedChange = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("create"), environment: text }),
    z.strictObject({ kind: z.literal("remove-secret"), environment: text, secret: text }),
    z.strictObject({ kind: z.literal("remove-command"), environment: text, command: text }),
    z.strictObject({ kind: z.literal("remove-environment"), environment: text }),
    z.strictObject({ kind: z.literal("bind-none"), track: text }),
    z.strictObject({ kind: z.literal("unbind"), target, name: text }),
  ])
  .meta({ id: "EnvironmentUnsignedChange", description: "A change that needs no signature" });

export const environmentChallengeBody = z
  .strictObject({ change: signedChange, version: z.string().max(100).describe("The version of GET /environments the page shows") })
  .meta({ id: "EnvironmentChallengeRequest" });
export const environmentSignBody = z
  .strictObject({ content: signedContent, assertion: z.record(z.string(), z.unknown()).optional() })
  .meta({ id: "EnvironmentSignRequest" });
/** The store's own rules say what is wrong with the name and the value, and repeat neither. */
export const environmentValueBody = z
  .strictObject({
    secret: text.describe("The name the value is stored under"),
    value: z.string().describe("The value, stored as it is: one line of 12 to 8192 printable ASCII characters, with no space at either end"),
    replace: z.boolean().describe("Whether a value is stored under the name already, which this one replaces; 409 when it is not so"),
    assertion: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ id: "EnvironmentValueRequest" });
export const environmentChangeBody = z.strictObject({ change: unsignedChange }).meta({ id: "EnvironmentChangeRequest" });

const standing = {
  counts: z.literal(true).optional().describe("There when it counts; else `why` is"),
  why: z.string().optional().describe("Why it does not count"),
};
const entryRow = z
  .strictObject({ secret: z.string(), hosts: z.array(z.string()), wildcard: z.boolean(), header: z.string(), prefix: z.string(), variable: z.string(), at: z.string().describe("When it was signed"), ...standing })
  .meta({ id: "EnvironmentSecret" });
const commandRow = z
  .strictObject({
    command: z.string(),
    ...commandParts(),
    at: z.string().describe("When it was signed"),
    ...standing,
  })
  .meta({ id: "EnvironmentCommand", description: "A broker command: a program that a worker with the environment runs outside its sandbox with `klyro worker run`" });
const bindingRow = z
  .strictObject({ kind: target, target: z.string(), environment: z.string().nullable().describe("null for none on purpose"), ...standing })
  .meta({ id: "EnvironmentBinding" });

export const environmentsSchema = z
  .strictObject({
    version: z.string().describe("The SHA-256 of the environments file, or of nothing when there is none"),
    passkey: z.enum(["registered", "missing", "unreadable"]).describe("The Mac's passkey"),
    environments: z.array(z.strictObject({ name: z.string(), secrets: z.array(entryRow), commands: z.array(commandRow) })),
    bindings: z.array(bindingRow),
    stored: z.array(z.string()).optional().describe("The names the secret store has a value for; absent when it cannot be listed"),
  })
  .meta({ id: "Environments" });

export const environmentChallengeSchema = z
  .strictObject({
    options: webauthnOptionsSchema,
    content: signedContent,
    before: z.union([entryRow, commandRow, bindingRow]).optional().describe("The entry, the broker command or the binding that stands now"),
    repos: z.array(z.strictObject({ repo: z.string(), environment: z.string() })).optional().describe("For the removal of a track's binding: each bound repo with its environment"),
  })
  .meta({ id: "EnvironmentChallenge" });

export type EnvironmentSchemaChecks = [
  Assert<Matches<z.infer<typeof environmentsSchema>, EnvironmentsView>>,
  Assert<Matches<Omit<z.infer<typeof environmentChallengeSchema>, "options">, Omit<EnvironmentChallenge, "options">>>,
  Assert<Matches<z.infer<typeof signedChange>, SignedChange>>,
  Assert<Matches<z.infer<typeof signedContent>, SignedContent>>,
  Assert<Matches<z.infer<typeof unsignedChange>, UnsignedChange>>,
];
