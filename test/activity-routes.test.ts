import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ActivityLog } from "../src/activity-log.js";
import { RECORDED_ROUTES, recorded, type Recording, UNRECORDED_ROUTES } from "../src/web/activity.js";
import { API_ROUTES, type RouteContext } from "../src/web/api.js";
import { FakeClock, tempDir } from "./helpers.js";

/** Stands in every free text field and value: none of it may reach a line. */
const M = "MARKER-do-not-log";
const ASSERTION = { id: M, response: { signature: M } };
const URL_OF = (n: number) => `https://github.com/o/r/issues/${n}?token=${M}#${M}`;
const DEVICE = "0b9f7c1e-1111-4222-8333-444455556666";

const idOf = (n: number) => `N-${n.toString(16).padStart(6, "0")}`;
const idsFrom = (first: number, count: number) => Array.from({ length: count }, (_, i) => idOf(first + i));
/** 100 characters, as a repo's name on GitHub may be long. */
const LONG_NAME = `o/${"r".repeat(98)}`;

/** A workspace's and a repo's name are in lower case, so the marker is too. */
const LINEAR_MAPPING = { workspace: M.toLowerCase(), prefix: "APP", team: DEVICE, repo: `o/${M.toLowerCase()}` };

interface Sample {
  readonly body: unknown;
  readonly params?: Record<string, string>;
  /** Undefined: the line names no subject. */
  readonly subject: string | undefined;
}

/** One request per recorded route, more where a route takes several kinds. */
const SAMPLES: Readonly<Record<string, readonly Sample[]>> = {
  postDecisionAnswer: [{ params: { id: "cache-1" }, body: { chosen: M, note: M, digest: M, assertion: ASSERTION }, subject: "cache-1" }],
  postDecisionWithdraw: [{ params: { id: "cache-1" }, body: { reason: M }, subject: "cache-1" }],
  postDecisionBatchAnswer: [{ body: { entries: [{ id: "trust-a", digest: M }, { id: "trust-b", digest: M }], chosen: M, assertion: ASSERTION }, subject: "trust-a trust-b" }],
  postSettings: [
    { body: { kind: "config", key: "timeZone", value: M, assertion: ASSERTION }, subject: "timeZone" },
    { body: { kind: "switch", track: URL_OF(1), name: "autoMerge", value: M, assertion: ASSERTION }, subject: "o/r#1 autoMerge" },
  ],
  postConfig: [{ body: { key: "gates.autoMerge", value: M, assertion: ASSERTION }, subject: "gates.autoMerge" }],
  postRoleSet: [{ body: { kind: "set", role: "worker", key: "model", value: M }, subject: "worker model" }],
  postPrompt: [{ body: { role: "worker", text: M, assertion: ASSERTION }, subject: "worker" }],
  postTrackAdd: [{ body: { issue: URL_OF(9) }, subject: "o/r#9" }],
  postTrackRemove: [{ body: { issue: URL_OF(9) }, subject: "o/r#9" }],
  postTrackName: [{ body: { issue: URL_OF(9), name: M }, subject: "o/r#9" }],
  postTicketStatus: [{ body: { issue: URL_OF(2), status: M }, subject: "o/r#2" }],
  postTicketClaim: [{ body: { issue: URL_OF(2) }, subject: "o/r#2" }],
  postTicketApproveMerge: [{ body: { issue: URL_OF(2) }, subject: "o/r#2" }],
  postTicketPriority: [{ body: { issue: URL_OF(2), on: true, assertion: ASSERTION }, subject: "o/r#2" }],
  postSessionStart: [{ body: { role: "worker", issue: URL_OF(2), track: URL_OF(1) }, subject: "worker o/r#2" }],
  postSessionStop: [{ body: { session: "klyro-worker-x", keepWorktree: false, force: true }, subject: "klyro-worker-x" }],
  postSessionSend: [{ body: { session: "klyro-worker-x", text: M }, subject: "klyro-worker-x" }],
  postSessionChoose: [{ body: { session: "klyro-worker-x", option: 7 }, subject: "klyro-worker-x" }],
  postFindingPromote: [
    { body: { id: "N-abc123", track: URL_OF(1) }, subject: "N-abc123 o/r#1" },
    { body: { id: "N-abc123", others: ["N-00000b", "N-abc123", "N-00000b"], track: URL_OF(1) }, subject: "N-abc123 N-00000b o/r#1" },
    // 195 characters are left beside the track: 20 ids of 8 and their spaces take 179.
    { body: { id: idOf(0), others: idsFrom(1, 19), track: URL_OF(1) }, subject: `${idsFrom(0, 20).join(" ")} o/r#1` },
    // A long repo leaves room for fewer, and the track stays whole.
    { body: { id: idOf(0), others: idsFrom(1, 19), track: `${LONG_NAME}#1` }, subject: `${idsFrom(0, 9).join(" ")} +11 more ${LONG_NAME}#1` },
  ],
  postFindingDismiss: [
    { body: { id: "N-abc123", reason: M }, subject: "N-abc123" },
    { body: { id: "N-abc123", others: ["N-00000b", "N-abc123", "N-00000b"], reason: M }, subject: "N-abc123 N-00000b" },
    { body: { id: idOf(0), others: idsFrom(1, 499), reason: M }, subject: `${idsFrom(0, 21).join(" ")} +479 more` },
  ],
  postMisuseSettle: [{ body: { session: "klyro-worker-o-r-2-0a1b2c", seen: "2026-12-10T12:00:00.000Z 1" }, subject: "klyro-worker-o-r-2-0a1b2c" }],
  postMemoryForget: [{ body: { repo: "o/r", id: "M-abc123", reason: M, at: M, assertion: ASSERTION }, subject: "o/r M-abc123" }],
  postMemoryRuling: [{ body: { repo: "o/r", id: "M-abc123", text: M, at: M, assertion: ASSERTION }, subject: "o/r M-abc123" }],
  postAdminAction: [
    { body: { action: { id: "remote-setup", httpsPort: 8443 }, assertion: ASSERTION }, subject: "remote-setup" },
    { body: { action: { id: "remote-off" }, assertion: ASSERTION }, subject: "remote-off" },
    { body: { action: { id: "remote-key-remove", key: `abcdefgh${M}` }, assertion: ASSERTION }, subject: "remote-key-remove abcdefgh" },
  ],
  postDevices: [
    { body: { action: { id: "device-revoke", device: DEVICE }, assertion: ASSERTION }, subject: `device-revoke ${DEVICE}` },
    { body: { action: { id: "client-revoke", client: DEVICE }, assertion: ASSERTION }, subject: `client-revoke ${DEVICE}` },
    { body: { action: { id: "settle-notice", notice: `client:${DEVICE}` }, assertion: ASSERTION }, subject: `settle-notice client:${DEVICE}` },
    { body: { action: { id: "sign-out-everywhere" }, assertion: ASSERTION }, subject: "sign-out-everywhere" },
    { body: { action: { id: "device-key-add", client: DEVICE, publicKey: M, proof: M, label: M }, assertion: ASSERTION }, subject: `device-key-add ${DEVICE}` },
  ],
  postHealthAction: [{ body: { action: "uninstall", assertion: ASSERTION }, subject: "uninstall" }],
  postOAuthAnswer: [{ body: { query: `response_type=code&client_id=client-1&state=${M}&scope=${M}&redirect_uri=${M}`, approve: true, assertion: ASSERTION }, subject: "client-1" }],
  postRunner: [{ body: { peek: false }, subject: undefined }],
  postClerk: [{ body: { dryRun: false }, subject: undefined }],
  postPushPhone: [
    { body: { platform: "android", token: M }, subject: undefined },
    { body: { platform: "ios", token: "ab".repeat(32), environment: "sandbox" }, subject: undefined },
  ],
  postPushPhoneRemove: [{ body: {}, subject: undefined }],
  postAway: [{ body: { on: true, assertion: ASSERTION }, subject: undefined }],
  postUpdatesRun: [{ body: { assertion: ASSERTION }, subject: undefined }],
  postReleaseNotNow: [{ body: { commit: "a".repeat(40) }, subject: undefined }],
  postPasskeyReplace: [{ body: { assertion: ASSERTION }, subject: undefined }],
  postRemoteEnroll: [{ body: { assertion: ASSERTION }, subject: undefined }],
  postDraftApprove: [{ params: { id: "dr-0a1b2c3d" }, body: { revision: 2, hash: M, at: M, assertion: ASSERTION }, subject: "dr-0a1b2c3d revision 2" }],
  postDraftChangeSettle: [{ params: { id: "dr-0a1b2c3d" }, body: { number: 2 }, subject: "dr-0a1b2c3d 2" }],
  postDraftReturn: [{ params: { id: "dr-0a1b2c3d" }, body: { revision: 2, hash: M, reason: M }, subject: "dr-0a1b2c3d revision 2" }],
  postEnvironmentSign: [
    { body: { content: { kind: "secret", environment: "prod", secret: "openai", hosts: [M], wildcard: false, header: M, prefix: M, variable: M, at: M }, assertion: ASSERTION }, subject: "secret prod openai" },
    { body: { content: { kind: "command", environment: "prod", command: "report", program: M, args: [M, { prefix: M, kind: M }], variables: [{ variable: M, secret: M }], at: M }, assertion: ASSERTION }, subject: "command prod report" },
    { body: { content: { kind: "bind", target: "track", name: URL_OF(1), environment: "prod", at: M }, assertion: ASSERTION }, subject: "bind track o/r#1 prod" },
    { body: { content: { kind: "bind", target: "repo", name: "O/r", environment: "prod", at: M }, assertion: ASSERTION }, subject: "bind repo o/r prod" },
    { body: { content: { kind: "unbind", target: "track", name: "o/r#1", environment: M, at: M }, assertion: ASSERTION }, subject: "unbind track o/r#1" },
  ],
  postEnvironmentChange: [
    { body: { change: { kind: "create", environment: "prod" } }, subject: "create prod" },
    { body: { change: { kind: "remove-secret", environment: "prod", secret: "openai" } }, subject: "remove-secret prod openai" },
    { body: { change: { kind: "remove-command", environment: "prod", command: "report" } }, subject: "remove-command prod report" },
    { body: { change: { kind: "remove-environment", environment: "prod" } }, subject: "remove-environment prod" },
    { body: { change: { kind: "bind-none", track: URL_OF(1) } }, subject: "bind-none o/r#1" },
    { body: { change: { kind: "unbind", target: "track", name: URL_OF(1) } }, subject: "unbind track o/r#1" },
    { body: { change: { kind: "unbind", target: "repo", name: "O/r" } }, subject: "unbind repo o/r" },
  ],
  postEnvironmentValue: [{ body: { secret: "openai", value: M, replace: true, assertion: ASSERTION }, subject: "value openai" }],
  postLinearKey: [
    { body: { action: "linear-key-set", value: M, assertion: ASSERTION }, subject: "linear-key-set" },
    { body: { action: "linear-key-remove", assertion: ASSERTION }, subject: "linear-key-remove" },
  ],
  postLinearConnection: [
    { body: { action: { id: "linear-connect", mapping: LINEAR_MAPPING, seen: { tracker: "github", linear: null, stops: [M] } }, assertion: ASSERTION }, subject: "linear-connect" },
    { body: { action: { id: "linear-disconnect", seen: { tracker: "linear", linear: LINEAR_MAPPING, stops: [M] } }, assertion: ASSERTION }, subject: "linear-disconnect" },
  ],
  postRuntimeSignIn: [
    { body: { runtime: "codex", sessions: false, assertion: ASSERTION }, subject: "codex" },
    { body: { runtime: "codex", sessions: true, assertion: ASSERTION }, subject: "codex sessions" },
  ],
  postCodeHostSignIn: [{ body: { provider: "github", assertion: ASSERTION }, subject: "github" }],
};

/** The names of an answer's own fields, in each of its shapes. */
function topLevelFields(schema: z.core.JSONSchema.BaseSchema, defs = schema.$defs ?? {}): string[] {
  const named = defs[schema.$ref?.replace("#/$defs/", "") ?? ""];
  const shapes = [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])] as z.core.JSONSchema.BaseSchema[];
  return [...Object.keys(schema.properties ?? {}), ...[...(named !== undefined ? [named] : []), ...shapes].flatMap((shape) => topLevelFields(shape, defs))];
}

/** Runs one request through `recorded` with a real log, sign-in off, and gives its lines. */
async function linesOf(action: string, sample: { body: unknown; params?: Record<string, string> }, log?: Pick<ActivityLog, "append">) {
  const real = new ActivityLog({ stateDir: await tempDir(), clock: new FakeClock() });
  const reported: string[] = [];
  const recording: Recording = {
    log: log ?? real,
    page: { kind: "local-browser" } as Recording["page"],
    identity: { live: async () => [] },
    signInConfig: { signInOn: async () => false },
    report: (line) => void reported.push(line),
  };
  const context = { params: sample.params ?? {}, body: sample.body, req: { headers: {} }, query: new URLSearchParams() } as unknown as RouteContext;
  const answer = await recorded(recording, action, context, async () => ({ done: true }), () => true);
  expect(answer).toEqual({ done: true });
  return { entries: await real.read(10), reported };
}

describe("the recorded actions", () => {
  it("lists every POST route in exactly one of the two lists, and nothing else", () => {
    const posts = API_ROUTES.filter((r) => r.method === "POST").map((r) => r.id);
    const listed = [...Object.keys(RECORDED_ROUTES), ...UNRECORDED_ROUTES];
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...posts].sort());
  });

  it("has a sample of each recorded route here", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(Object.keys(RECORDED_ROUTES).sort());
  });

  it.each(Object.entries(SAMPLES))("names what %s was done to, and nothing the request says besides", async (action, samples) => {
    const schema = API_ROUTES.find((r) => r.id === action)?.body;
    for (const sample of samples) {
      // As `dispatch` parses it: a field renamed in the schema fails here, not only in the log.
      const { entries } = await linesOf(action, { ...sample, body: schema?.parse(sample.body) });
      expect(entries).toEqual([
        { at: "2026-12-10T12:00:00.000Z", actor: { client: "local-browser", device: null }, signed: false, action, ...(sample.subject !== undefined ? { subject: sample.subject } : {}), ok: true },
      ]);
      expect(JSON.stringify(entries)).not.toContain(M);
    }
  });

  it("takes an answer's own ok for whether the action succeeded, which only these routes answer with", () => {
    const withOk = API_ROUTES.filter((r) => {
      if (!Object.hasOwn(RECORDED_ROUTES, r.id) || typeof r.response === "string") return false;
      return topLevelFields(z.toJSONSchema(r.response, { io: "output", unrepresentable: "any" })).includes("ok");
    });
    // A route added here must mean "the action failed" by `ok: false`: `recorded` logs it so.
    expect(withOk.map((r) => r.id)).toEqual(["postHealthAction"]);
  });

  it("writes no line for an unrecorded route, or a request that changes nothing", async () => {
    for (const action of UNRECORDED_ROUTES) expect((await linesOf(action, { body: {} })).entries, action).toEqual([]);
    expect((await linesOf("postRunner", { body: { peek: true } })).entries).toEqual([]);
    expect((await linesOf("postClerk", { body: { dryRun: true } })).entries).toEqual([]);
    expect((await linesOf("postOAuthAnswer", { body: { query: "client_id=c", approve: false } })).entries).toEqual([]);
  });

  it("writes whole ids of a long batch, then how many are left out", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `trust-klyro-worker-o-r-${String(i).padStart(2, "0")}-abcdef`);
    const { entries } = await linesOf("postDecisionBatchAnswer", { body: { entries: ids.map((id) => ({ id, digest: M })), chosen: M } });
    const subject = entries[0]?.subject ?? "";
    expect(subject.length).toBeLessThanOrEqual(200);
    const [, listed = "", more = ""] = /^(.*) \+(\d+) more$/.exec(subject) ?? [];
    const kept = listed.split(" ");
    expect(kept).toEqual(ids.slice(0, kept.length));
    expect(kept.length + Number(more)).toBe(20);
    // One more would not have fitted.
    expect(`${ids.slice(0, kept.length + 1).join(" ")} +${19 - kept.length} more`.length).toBeGreaterThan(200);
  });

  it("writes the line without a subject when it cannot be found, and leaves the action done", async () => {
    const { entries, reported } = await linesOf("postTicketStatus", { body: { issue: "not a ref" } });
    expect(entries).toMatchObject([{ action: "postTicketStatus", ok: true }]);
    expect(entries[0]).not.toHaveProperty("subject");
    expect(reported).toEqual([]);
  });

  it("answers as usual when the line cannot be written, and says so without the request", async () => {
    const { reported } = await linesOf("postSessionSend", { body: { session: "klyro-worker-x", text: M } }, { append: async () => Promise.reject(new Error("no space left on device")) });
    expect(reported).toEqual(["The activity log has no line for one change made in the web app: no space left on device"]);
  });
});
