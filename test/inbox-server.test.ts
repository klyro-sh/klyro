import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { askRunsFile } from "../src/ask-runs.js";
import { buildProgram } from "../src/cli.js";
import { blindPrompt, parseBlindReply, runBlindPick } from "../src/decisions/blind.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { decisionSchema } from "../src/decisions/model.js";
import { createInbox, trackRegistry } from "../src/context.js";
import { DecisionStore } from "../src/decisions/store.js";
import type { RunOptions, RunResult } from "../src/exec.js";
import { guardBash } from "../src/plugin/hooks.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { findingQuestion, findingQuestionId, type HeldFinding } from "../src/pipeline/held-findings.js";
import { DEFAULT_SWITCHES, TrackRegistry } from "../src/tracks/registry.js";
import { parseConfig, type RawConfig } from "../src/config.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { decisionsSchema, settingsHelpSchema, settingsSchema, shippedDetailsSchema, shippedSchema } from "../src/web/schemas.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { SECURITY_HEADERS, withdraw } from "../src/web/server.js";
import { UpdateRefused, type UpdatesService } from "../src/updates.js";
import { sampleDecision, sampleTriageDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { SoftAuthenticator } from "./soft-authenticator.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";
import { serve } from "./serve-inbox.js";

/** Makes the nth write of a decision file fail with "disk full", once armed. */
const disk = vi.hoisted(() => ({ failOn: 0, writes: 0 }));
vi.mock("../src/fsutil.js", async (importOriginal) => (await import("./disk-fault.js")).failingDecisionWrites(disk, importOriginal));

/** A raw request, for headers fetch will not let a page set. */
function raw(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, ...(res.headers.location !== undefined ? { location: res.headers.location } : {}) });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("inbox server", () => {
  it("serves the web app as localhost only, with a strict CSP", async () => {
    const { server, origin } = await serve();
    for (const path of ["/inbox", "/board", "/shipped", "/memory", "/system", "/system?tab=updates", "/settings", "/design", "/more", "/oauth/authorize?client_id=c1&state=a%2Fb"]) {
      const page = await fetch(`${origin}${path}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("/assets/app-1a2b.js");
      expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(page.headers.get("x-frame-options")).toBe("DENY");
    }
    const query = "/oauth/authorize?client_id=c1&state=a%2Fb%20c&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcb";
    for (const host of ["127.0.0.1", "[::1]"]) {
      expect(await raw(server.port, query, { Host: `${host}:${server.port}` })).toEqual({ status: 302, location: `http://localhost:${server.port}${query}` });
    }
    const script = await fetch(`${origin}/assets/app-1a2b.js`);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(script.headers.get("cache-control")).toContain("immutable");
    expect((await fetch(`${origin}/favicon.svg`)).headers.get("content-type")).toBe("image/svg+xml");
    expect((await raw(server.port, "/", { Host: `localhost:${server.port}` })).location).toBe("/inbox");
    // Nothing outside the app's folder, and only the file types it builds.
    for (const path of ["/../secret.js", "/assets/..%2f..%2fsecret.js", "/assets/%2e%2e/%2e%2e/secret.js", "/..%2fsecret.js", "/assets/../../config.json", "/assets/%2e%2e/config.json", "/config.json", "/index.html.bak", "/elsewhere"]) {
      expect((await raw(server.port, path, { Host: `localhost:${server.port}` })).status).toBe(404);
    }
    expect(await raw(server.port, "/inbox", { Host: `127.0.0.1:${server.port}` })).toEqual({
      status: 302,
      location: `http://localhost:${server.port}/inbox`,
    });
    // DNS rebinding: another name pointed at this machine.
    for (const path of ["/inbox", "/more"]) expect((await raw(server.port, path, { Host: `evil.example:${server.port}` })).status).toBe(421);
  });

  it.each([true, false])("serves the approval page with the strict policy, whether sign-in is on or off (%s)", async (signIn) => {
    const { origin } = await serve({ config: JSON.stringify({ timeZone: "UTC", identity: { signIn } }) });
    const page = await fetch(`${origin}/oauth/authorize?client_id=c1`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/assets/app-1a2b.js");
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(page.headers.get(name), name).toBe(value);
    expect([page.headers.get("x-frame-options"), page.headers.get("cache-control")]).toEqual(["DENY", "no-store"]);
    expect(page.headers.get("content-security-policy")).toContain("style-src 'self';");
  });

  it("sends each old address to its new one, with its query", async () => {
    const { server } = await serve();
    expect(server.url).toBe(`http://localhost:${server.port}/inbox`);
    const get = (path: string, host = "localhost") => raw(server.port, path, { Host: `${host}:${server.port}` });
    for (const [from, to] of [
      ["/", "/inbox"],
      ["/decisions?id=a%26b", "/inbox?id=a%26b"],
      ["/now", "/board"],
      ["/improve?finding=N-1&tab=x", "/system?tab=improve&finding=N-1"],
      ["/health", "/system?tab=health"],
      ["/updates", "/system?tab=updates"],
    ] as const) {
      expect(await get(from), from).toEqual({ status: 302, location: to });
    }
    // From an address, straight to the new page on the name passkeys are bound to.
    const local = `http://localhost:${server.port}`;
    for (const host of ["127.0.0.1", "[::1]"]) {
      expect(await get("/decisions?id=x", host)).toEqual({ status: 302, location: `${local}/inbox?id=x` });
      expect(await get("/system?tab=updates", host)).toEqual({ status: 302, location: `${local}/system?tab=updates` });
      expect(await get("/", host)).toEqual({ status: 302, location: `${local}/inbox` });
    }
    expect(await get("/decisions/")).toEqual({ status: 404 });
    // The Host check comes before every redirect.
    expect(await get("/decisions", "evil.example")).toEqual({ status: 421 });
  });

  it("never lets a query choose where a redirect goes", async () => {
    const { server } = await serve();
    for (const host of ["localhost", "127.0.0.1"]) {
      const get = (path: string) => raw(server.port, path, { Host: `${host}:${server.port}` });
      const base = host === "localhost" ? "" : `http://localhost:${server.port}`;
      for (const [from, start] of [
        ["/decisions?//evil.example", "/inbox?"],
        ["/decisions?%0d%0aX:%20y", "/inbox?"],
        ["/health?tab=//evil.example", "/system?tab=health"],
      ] as const) {
        const { status, location } = await get(from);
        expect(status, from).toBe(302);
        expect(location?.startsWith(base + start), `${from} to ${location}`).toBe(true);
        expect(location).not.toMatch(/[\r\n]/);
      }
      expect((await get("//evil.example/decisions")).location ?? "").not.toContain("evil.example");
    }
  });

  it("refuses API calls without its header, from other pages, without an origin, or not in JSON", async () => {
    const { api, origin } = await serve();
    expect((await api("/api/decisions", undefined, { "X-Klyro": "0" })).status).toBe(403);
    expect((await api("/api/decisions", undefined, { Origin: "http://evil.example" })).status).toBe(403);
    const noOrigin = await fetch(`${origin}/api/passkey/options`, { method: "POST", headers: { "X-Klyro": "1", "Content-Type": "application/json" }, body: "{}" });
    expect(noOrigin.status).toBe(403);
    expect((await api("/api/passkey/options", {}, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await api("/api/passkey/options", { pad: "x".repeat(300_000) })).status).toBe(413);
  });

  it("moves the sign-in devices to the new passkey when the passkey is replaced", async () => {
    const { api, origin, passkeys, identity, dir } = await serve({ admin: true });
    const old = new SoftAuthenticator(origin);
    const first = await api("/api/passkey/options", {});
    expect((await api("/api/passkey/register", { response: old.register(first.body as { challenge: string }) })).body).toEqual({ registered: true });
    const record = await passkeys.read();
    if (record === undefined) throw new Error("no passkey");
    await identity.addDevice({ kind: "local-browser", label: "Safari", credentialId: record.id, publicKey: record.publicKey });
    // Another algorithm on record, so only the new key's own can put -7 back.
    const devicesFile = join(dir, "identity", "devices.json");
    const stored = JSON.parse(await readFile(devicesFile, "utf8")) as { version: 1; devices: Array<Record<string, unknown>> };
    for (const d of stored.devices) d.alg = -257;
    await writeFile(devicesFile, JSON.stringify(stored));
    const action = { kind: "admin", action: { id: "passkey-replace" } };
    const challenge = await api("/api/admin/sign", { action });
    expect(challenge.status).toBe(200);
    const replace = await api("/api/admin/passkey/replace", { assertion: old.sign(challenge.body as { challenge: string }) });
    expect(replace.status).toBe(200);
    const next = new SoftAuthenticator(origin);
    const registered = await api("/api/passkey/register", { response: next.register(replace.body.options as { challenge: string }) });
    expect(registered).toMatchObject({ status: 200, body: { registered: true } });
    expect((await passkeys.read())?.id).toBe(next.id);
    expect((await identity.devices()).map((d) => [d.credentialId, d.alg])).toEqual([[next.id, -7]]);
  });

  it("still reports a replaced passkey as registered when the sign-in devices cannot be moved", async () => {
    const { api, origin, passkeys, identity, dir } = await serve({ admin: true });
    const old = new SoftAuthenticator(origin);
    const first = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: old.register(first.body as { challenge: string }) });
    const record = await passkeys.read();
    if (record === undefined) throw new Error("no passkey");
    await identity.addDevice({ kind: "local-browser", label: "Safari", credentialId: record.id, publicKey: record.publicKey });
    // A folder where the sessions file should be: moving the devices fails with EISDIR, not an IdentityStoreError.
    await mkdir(join(dir, "identity", "sessions.json"));
    const challenge = await api("/api/admin/sign", { action: { kind: "admin", action: { id: "passkey-replace" } } });
    const replace = await api("/api/admin/passkey/replace", { assertion: old.sign(challenge.body as { challenge: string }) });
    const next = new SoftAuthenticator(origin);
    const registered = await api("/api/passkey/register", { response: next.register(replace.body.options as { challenge: string }) });
    expect(registered).toMatchObject({ status: 200, body: { registered: true } });
    expect((await passkeys.read())?.id).toBe(next.id);
    expect((await identity.devices()).map((d) => d.credentialId)).toEqual([record.id]);
  });

  it("returns gateSkipped for an unsigned ask-first answer on a track with requireSignature off", async () => {
    const { api, inbox, events } = await serve({ switches: { requireSignature: "false" } });
    const { decision } = await inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const answered = await api("/api/v1/decisions/deploy/answer", { chosen: "disk", note: "", digest: decision.digest });
    expect(answered).toMatchObject({ status: 200, body: { settled: true, told: true, gateSkipped: true, signature: { state: "unsigned" } } });
    expect((await events.read(parseTicketRef("o/r#1"))).map((e) => e.type)).toEqual(["decision-answered", "gate-skipped"]);
  });

  it("says that a page's answer to a merge question is signed once a passkey is registered, on a track without signatures", async () => {
    const { api, origin, inbox, dir } = await serve();
    await new TrackRegistry(join(dir, "tracks.json")).setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    const { decision } = await inbox.post(sampleDecision({ id: "merge-1-x", askFirst: "production" }));
    const views = async () => (await api("/api/v1/decisions")).body.decisions;
    expect(await views()).toMatchObject([{ needsSignature: false, signOnPage: false, settled: false }]);
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    expect(await views()).toMatchObject([{ needsSignature: false, signOnPage: true, settled: false }]);
    const body = { chosen: "disk", note: "", digest: decision.digest };
    expect((await api("/api/v1/decisions/merge-1-x/answer", body)).status).toBe(409);
    const challenge = await api("/api/v1/decisions/merge-1-x/challenge", { chosen: "disk", note: "" });
    const signed = await api("/api/v1/decisions/merge-1-x/answer", { ...body, assertion: key.sign(challenge.body as { challenge: string }) });
    expect(signed).toMatchObject({ status: 200, body: { needsSignature: false, signOnPage: true, settled: true, gateSkipped: false, signature: { state: "signed" } } });
  });

  it("registers a passkey, signs an ask-first answer, and tells the track's manager", async () => {
    const recorded: string[] = [];
    const { api, origin, inbox, events } = await serve({ onAnswered: (id) => recorded.push(id) });
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    expect((await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) })).body).toEqual({ registered: true });

    const { decision } = await inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    const listed = await api("/api/decisions");
    expect(listed.body).toMatchObject({ passkey: true, decisions: [{ needsSignature: true, decision: { posted: { id: "deploy" } } }] });

    const unsigned = await api("/api/decisions/deploy/answer", { chosen: "disk", note: "", digest: decision.digest });
    expect(unsigned.status).toBe(409);

    const challenge = await api("/api/decisions/deploy/challenge", { chosen: "disk", note: "go" });
    const answered = await api("/api/decisions/deploy/answer", {
      chosen: "disk",
      note: "go",
      digest: decision.digest,
      assertion: key.sign(challenge.body as { challenge: string }),
    });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ settled: true, told: true, gateSkipped: false, signature: { state: "signed" } });
    expect((await events.read(parseTicketRef("o/r#1"))).map((e) => e.type)).toEqual(["decision-answered"]);

    // A stale page, or a signature for another option, is refused.
    const again = await api("/api/decisions/deploy/challenge", { chosen: "none", note: "" });
    const mismatched = await api("/api/decisions/deploy/answer", {
      chosen: "disk",
      note: "",
      digest: decision.digest,
      assertion: key.sign(again.body as { challenge: string }),
    });
    expect(mismatched.status).toBe(403);
    expect((await api("/api/decisions/deploy/answer", { chosen: "disk", note: "", digest: "stale" })).status).toBe(409);
    expect((await api("/api/passkey/options", {})).status).toBe(403);
    // Only the answer that was recorded is passed on (it starts the clerk for a merge).
    expect(recorded).toEqual(["deploy"]);
  });
});

describe("trust-folder decisions on the page", () => {
  it("refuses an unsigned answer, an answer with no passkey, and any withdraw; shows no rawPosted", async () => {
    const { api, inbox, origin, dir } = await serve();
    const { decision } = await inbox.post(sampleTrustDecision(), { clerk: true });
    const unsigned = await api("/api/v1/decisions/trust-w-1/answer", { chosen: "trust", note: "", digest: decision.digest });
    expect(unsigned.status).toBe(409);
    expect(JSON.stringify(unsigned.body)).toContain("answer it on the inbox page");
    // A real challenge, signed by the key that was registered, counts for nothing once no passkey is registered.
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const challenge = await api("/api/v1/decisions/trust-w-1/challenge", { chosen: "trust", note: "" });
    expect(challenge.status).toBe(200);
    await rm(join(dir, "passkey.json"));
    const noKey = await api("/api/v1/decisions/trust-w-1/answer", { chosen: "trust", note: "", digest: decision.digest, assertion: key.sign(challenge.body as { challenge: string }) });
    expect(noKey.status).toBe(403);
    expect(JSON.stringify(noKey.body)).toContain("no passkey is registered");
    const withdrawn = await api("/api/v1/decisions/trust-w-1/withdraw", { reason: "x" });
    expect(withdrawn.status).toBe(409);
    expect((await inbox.store.get("trust-w-1")).status).toBe("open");
    const listed = await api("/api/v1/decisions");
    expect(JSON.stringify(listed.body)).not.toContain("rawPosted");
    expect(listed.body).toMatchObject({ decisions: [{ needsSignature: true, decision: { posted: { askFirst: "trust-folder", trust: { folder: "/work/o/r/2" } } } }] });
  });

  it("tells the manager that the clerk acts on a signed answer", async () => {
    const { api, inbox, origin, events } = await serve();
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const { decision } = await inbox.post(sampleTrustDecision(), { clerk: true });
    const challenge = await api("/api/v1/decisions/trust-w-1/challenge", { chosen: "trust", note: "" });
    const answered = await api("/api/v1/decisions/trust-w-1/answer", {
      chosen: "trust",
      note: "",
      digest: decision.digest,
      assertion: key.sign(challenge.body as { challenge: string }),
    });
    expect(answered.body).toMatchObject({ settled: true, signature: { state: "signed" } });
    expect(JSON.stringify(answered.body)).not.toContain("rawPosted");
    const [event] = await events.read(parseTicketRef("o/r#1"));
    expect(event?.detail).toBe('trust-w-1: the owner chose "trust" (Trust this folder); Klyro\'s clerk acts on it; do nothing.');
    expect(event?.detail).not.toContain("klyro decision acted");
  });
});

/** The clerk's held-finding question on o/r#9 (src/pipeline/held-findings.ts), as the clerk posts it. */
function heldFindingQuestion(): Record<string, unknown> {
  const finding: HeldFinding = { id: "abc", threadId: "PRRT_1", mention: "@klyro-worker-bee", severity: "low", title: "T", reason: "R", contestBy: "owner", contestedAt: "2026-12-10T12:00:00Z" };
  return findingQuestion("o/r#1", "o/r#2", { ref: parseChangeRef("o/r#9"), url: "https://github.com/o/r/pull/9", headSha: "c".repeat(40) }, finding);
}
const HELD_ID = findingQuestionId("o/r#9", "abc", "c".repeat(40));

describe("held-finding questions on the page", () => {
  it("tells the manager the clerk acts on a signed answer, and the page withdraws one with no CLI command", async () => {
    const { api, inbox, origin, events } = await serve();
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const { decision } = await inbox.post(heldFindingQuestion(), { clerk: true });
    const challenge = await api(`/api/v1/decisions/${HELD_ID}/challenge`, { chosen: "fix", note: "" });
    const answered = await api(`/api/v1/decisions/${HELD_ID}/answer`, { chosen: "fix", note: "", digest: decision.digest, assertion: key.sign(challenge.body as { challenge: string }) });
    expect(answered.body).toMatchObject({ settled: true, signature: { state: "signed" } });
    const [event] = await events.read(parseTicketRef("o/r#1"));
    expect(event?.detail).toContain("Klyro's clerk acts on it; nothing to do");

    await inbox.post({ ...heldFindingQuestion(), id: `${HELD_ID.slice(0, -10)}0123456789` }, { clerk: true });
    const withdrawn = await api(`/api/v1/decisions/${HELD_ID.slice(0, -10)}0123456789/withdraw`, { reason: "x" });
    expect(withdrawn.status).toBe(200);
    expect((await inbox.store.get(`${HELD_ID.slice(0, -10)}0123456789`)).status).toBe("withdrawn");
  });

  it("names no CLI command in the shared withdraw for one, and still withdraws it", async () => {
    const dir = await tempDir();
    const store = new DecisionStore({ dir, clock: new FakeClock() });
    await store.post(heldFindingQuestion());
    const result = await withdraw({ store }, HELD_ID, "x");
    expect(result.command).not.toContain("klyro decision withdraw");
    expect(result.command).toContain("Withdraw in the Inbox (no CLI command");
    expect((await store.get(HELD_ID)).status).toBe("withdrawn");

    await store.post(sampleDecision({ id: "close-track-1-x", session: "clerk", kind: "approval" }));
    expect((await withdraw({ store }, "close-track-1-x", "x")).command).toBe("Withdraw in the Inbox (no CLI command: klyro refuses to withdraw the question to close a finished track)");

    await store.post(sampleDecision({ id: "approve-section-1", session: "clerk", kind: "approval" }));
    expect((await withdraw({ store }, "approve-section-1", "x")).command).toBe("Withdraw in the Inbox (no CLI command: klyro refuses to withdraw the question about a changed approved section)");
  });
});

describe("a worker's request for a secret on the page", () => {
  it("takes \"added\" only once nothing is missing, and says what is", async () => {
    let missing = ["the secret store has no value for openai"];
    const { inbox, api } = await serve({ secretRequests: { missing: async () => missing, note: async () => "clean" } });
    const options = [{ id: "added", label: "I added it", effect: "x", example: "x" }, { id: "decline", label: "Do not give it", effect: "x", example: "x" }];
    const { decision } = await inbox.post(sampleDecision({ id: "secret-request-1", track: "o/r#1", ticket: "o/r#2", secretRequest: { secret: "openai", host: "api.example.com" }, options, recommended: "decline" }), { secretRequest: true });
    const answer = (note = "") => api("/api/decisions/secret-request-1/answer", { chosen: "added", note, digest: decision.digest });
    expect(await answer()).toMatchObject({ status: 409, body: { error: expect.stringContaining("the secret store has no value for openai") } });
    expect((await inbox.store.get("secret-request-1")).status).toBe("open");
    missing = [];
    const noted = await answer("zz-note");
    expect(noted.status).toBe(409);
    expect(JSON.stringify(noted.body)).not.toContain("zz-note");
    expect((await answer()).status).toBe(200);
  });
});

describe("a merge question about a pull request of the triage on the page", () => {
  it("is refused unsigned, taken signed with no event, and passed on once; withdrawn with no CLI command", async () => {
    const recorded: string[] = [];
    const { api, inbox, origin, dir } = await serve({ switches: { requireSignature: "false" }, onAnswered: (id) => recorded.push(id) });
    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const { decision } = await inbox.post(sampleTriageDecision(), { clerk: true });
    const route = "/api/v1/decisions/merge-triage-10-x";
    const listed = await api("/api/v1/decisions");
    decisionsSchema.parse(listed.body);
    expect(listed.body).toMatchObject({ decisions: [{ needsSignature: true, decision: { posted: { triage: true } }, related: [{ label: "Triage", missing: "on no track" }, { label: "o/r#10" }] }] });

    const body = { chosen: "merge", note: "", digest: decision.digest };
    expect((await api(`${route}/answer`, body)).status).toBe(409);
    expect(recorded).toEqual([]);
    const challenge = await api(`${route}/challenge`, { chosen: "merge", note: "" });
    const answered = await api(`${route}/answer`, { ...body, assertion: key.sign(challenge.body as { challenge: string }) });
    expect(answered).toMatchObject({ status: 200, body: { settled: true, told: true, gateSkipped: false, signature: { state: "signed" } } });
    expect(recorded).toEqual(["merge-triage-10-x"]);
    expect(await readdir(join(dir, "events")).catch(() => [])).toEqual([]);

    const withdrawn = await api(`${route}/withdraw`, { reason: "x" });
    expect(withdrawn.status).toBe(200);
    expect(JSON.stringify(withdrawn.body)).not.toContain("klyro decision withdraw");
    expect((await inbox.store.get("merge-triage-10-x")).status).toBe("withdrawn");
  });
});

describe("web app API", () => {
  it("says how to build the app when it is missing", async () => {
    const { origin } = await serve({ ui: false });
    const page = await fetch(`${origin}/board`);
    expect(page.status).toBe(503);
    expect(await page.text()).toContain("./zuke");
  });

  it("shows now, shipped and settings, keeping a GitHub failure on the page", async () => {
    const { api, events } = await serve();
    await events.append(parseTicketRef("o/r#1"), [{ type: "merged", ticket: "o/r#2", pr: "o/r#9", detail: "o/r#9 merged; o/r#2 is done" }]);
    await events.append(parseTicketRef("o/r#1"), [{ type: "ticket-closed", ticket: "o/r#3", session: "m1", detail: "closed as already fixed by m1: see src/a.ts" }]);
    const now = await api("/api/now");
    expect(now.status).toBe(200);
    expect(now.body).toMatchObject({ tracks: [{ ref: "o/r#1", error: "not signed in to GitHub" }], sessions: [] });
    expect(JSON.stringify(now.body.needsYou)).toContain("could not be read: not signed in to GitHub");
    // A ticket closed as already fixed is listed with its reason, and is no merge.
    const shipped = shippedSchema.parse((await api("/api/shipped")).body);
    expect(shipped).toMatchObject({ total: 1, timeZone: "UTC" });
    const items = shipped.days.flatMap((d) => d.items);
    expect(items.find((i) => i.ticket === "o/r#2")).toMatchObject({ pr: "o/r#9" });
    expect(items.find((i) => i.ticket === "o/r#2")).not.toHaveProperty("closed");
    expect(items.find((i) => i.ticket === "o/r#3")).toMatchObject({ closed: true, detail: "closed as already fixed by m1: see src/a.ts" });
    const details = await api("/api/v1/shipped/details?pr=O/R%239");
    expect(details.status).toBe(200);
    expect(shippedDetailsSchema.parse(details.body)).toMatchObject({ pr: "o/r#9", track: "o/r#1", ticket: "o/r#2" });
    expect((await api("/api/v1/shipped/details?pr=o/r%2310")).status).toBe(404);
    expect((await api("/api/v1/shipped/details?pr=nope")).status).toBe(400);
    expect((await api("/api/v1/shipped/details")).status).toBe(400);
    const settings = await api("/api/settings");
    const { defaults } = settingsSchema.parse(settings.body);
    expect(settings.body).toMatchObject({ settings: { timeZone: "UTC", awayHours: null }, tracks: [{ ref: "o/r#1" }], log: [] });
    expect(defaults.config).toMatchObject({
      maxWorkingSessions: "3",
      awayHours: "null",
      "sessions.manager.autoCompactPercent": "50",
      "sessions.manager.remoteControl": "owner",
      "sessions.worker.remoteControl": "off",
      "sessions.worker.model": "null",
    });
    expect(defaults.switches).toEqual(DEFAULT_SWITCHES);
  });

  it("changes settings and switches, shows the command it ran, and logs it", async () => {
    // Sign-in is off through the reader, so the file holds only what this test compares.
    const { api, configFile, dir } = await serve({ config: JSON.stringify({ timeZone: "UTC" }), signInConfig: { signInOn: async () => false } });
    const changed = await api("/api/settings", { kind: "config", key: "awayHours", value: '{"start":"23:00","end":"07:00"}' });
    expect(changed.status).toBe(200);
    expect(changed.body.command).toBe(`klyro config set awayHours '{"start":"23:00","end":"07:00"}'`);
    expect(JSON.parse(await readFile(configFile, "utf8"))).toEqual({ timeZone: "UTC", awayHours: { start: "23:00", end: "07:00" } });

    const flipped = await api("/api/settings", { kind: "switch", track: "o/r#1", name: "requireSignature", value: "false" });
    expect(flipped.body.command).toBe("klyro track set o/r#1 requireSignature false");
    expect(flipped.body.settings).toMatchObject({ tracks: [{ ref: "o/r#1", switches: { requireSignature: false } }] });
    expect((flipped.body.settings as { log: unknown[] }).log).toMatchObject([
      { by: "page", command: "klyro track set o/r#1 requireSignature false" },
      { by: "page", command: changed.body.command },
    ]);
    expect((await readFile(join(dir, "settings.log"), "utf8")).trim().split("\n")).toHaveLength(2);

    // Only the settings the page shows, each checked as the CLI checks it.
    expect((await api("/api/settings", { kind: "config", key: "sessions.claude", value: "/tmp/x" })).status).toBe(400);
    const bad = await api("/api/settings", { kind: "config", key: "maxWorkingSessions", value: "99" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("maxWorkingSessions");
    expect((await api("/api/settings", { kind: "switch", track: "o/r#7", name: "paused", value: "true" })).status).toBe(400);
    expect((await api("/api/settings", { kind: "switch", track: "not a ref", name: "paused", value: "true" })).status).toBe(400);
    expect((await api("/api/settings", { kind: "config", key: "timeZone", value: "UTC" }, { Origin: "http://evil.example" })).status).toBe(403);
  });

  it.each([
    ["true", {}, {}, { autoMerge: true }],
    ["default", { autoMerge: "false" }, { gates: { autoMerge: true } }, {}],
  ])("takes autoMerge %s unsigned only before a passkey is registered", async (value, switches: Record<string, string>, config: RawConfig, stored) => {
    const change = { kind: "switch", track: "o/r#1", name: "autoMerge", value };
    const open = await serve({ switches, config: JSON.stringify({ timeZone: "UTC", identity: { signIn: false }, ...config }) });
    const set = await open.api("/api/v1/settings", change);
    expect(set.status).toBe(200);
    expect(set.body.settings).toMatchObject({ tracks: [{ ref: "o/r#1", switches: { autoMerge: true } }] });
    expect(JSON.parse(await readFile(join(open.dir, "tracks.json"), "utf8")).tracks[0].switches).toEqual(stored);

    const locked = await serve({ switches, config: JSON.stringify({ timeZone: "UTC", identity: { signIn: false }, ...config }) });
    const key = new SoftAuthenticator(locked.origin);
    const options = await locked.api("/api/passkey/options", {});
    expect((await locked.api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) })).status).toBe(200);
    const before = await readFile(join(locked.dir, "tracks.json"), "utf8");
    expect((await locked.api("/api/v1/settings", change)).status).toBe(403);
    expect(await readFile(join(locked.dir, "tracks.json"), "utf8")).toBe(before);
  });

  it("refuses a switch on text that is no ref with 400 and the ref parser's message", async () => {
    const { api } = await serve();
    const refused = await api("/api/settings", { kind: "switch", track: "not a ref", name: "paused", value: "true" });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: '"not a ref" is not an issue: use owner/repo#123 or an https://github.com/owner/repo/issues/123 link' });
  });

  it("shows and changes each session role's auto-compact percentage and Remote Control", async () => {
    const { api, configFile } = await serve();
    expect((await api("/api/settings")).body).toMatchObject({
      settings: {
        manager: { autoCompactPercent: 50, remoteControl: "owner" },
        worker: { autoCompactPercent: null, remoteControl: "off" },
        triage: { autoCompactPercent: null, remoteControl: "off" },
        "track-author": { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off" },
      },
    });
    const set = (key: string, value: string) => api("/api/settings", { kind: "config", key, value });
    const changed = await set("sessions.worker.remoteControl", "owner");
    expect(changed).toMatchObject({ status: 200, body: { command: "klyro config set sessions.worker.remoteControl owner", settings: { settings: { worker: { remoteControl: "owner" } } } } });
    expect((await set("sessions.triage.autoCompactPercent", "null")).status).toBe(200);
    expect(JSON.parse(await readFile(configFile, "utf8")).sessions).toEqual({ worker: { remoteControl: "owner" }, triage: { autoCompactPercent: null } });
    for (const [key, value] of [["model", "opus"], ["effort", "high"], ["autoCompactPercent", "60"], ["remoteControl", "owner"]] as const) expect((await set(`sessions.track-author.${key}`, value)).status, key).toBe(200);
    expect((await api("/api/settings")).body).toMatchObject({ settings: { "track-author": { model: "opus", effort: "high", autoCompactPercent: 60, remoteControl: "owner" } } });
    // The runtime is a signed key, which this route does not take.
    expect((await set("sessions.track-author.runtime", "claude-code")).status).toBe(400);
    const role = await api("/api/roles", { kind: "set", role: "worker", key: "remoteControl", value: "owner" });
    expect(role.body.command).toBe("klyro role set worker remoteControl owner");

    const before = await readFile(configFile, "utf8");
    expect((await set("sessions.worker.remoteControl", "on")).status).toBe(400);
    expect((await set("sessions.manager.autoCompactPercent", "0")).status).toBe(400);
    expect((await set("sessions.claude", "/tmp/x")).status).toBe(400);
    expect((await api("/api/roles", { kind: "set", role: "worker", key: "remoteControl", value: "on" })).status).toBe(400);
    expect(await readFile(configFile, "utf8")).toBe(before);
  });
});

/** What Claude Code prints for a one-shot ask with this reply. */
const claudeAnswer = (reply: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: reply });

describe("blind pick", () => {
  async function decision() {
    const dir = await tempDir();
    const store = new DecisionStore({ dir, clock: new FakeClock() });
    return (await store.post(sampleDecision({ important: true, recommendedBecause: "SECRET-REASON", meanwhile: "SECRET-MEANWHILE" }))).decision;
  }

  it("never shows the recommendation, its reason, or what the asker does meanwhile", async () => {
    const d = await decision();
    const prompt = blindPrompt(d);
    expect(prompt).toContain(d.posted.question);
    expect(prompt).toContain("Cache on disk");
    expect(prompt).not.toMatch(/SECRET|recommend/i);
    // Options in id order, not the asker's.
    expect(prompt.indexOf("id: disk")).toBeLessThan(prompt.indexOf("id: none"));
  });

  it("reads PICK and REASON lines, and fails on anything else", async () => {
    const d = await decision();
    expect(parseBlindReply("PICK: none\nREASON: Fresh data matters more.", d)).toEqual({ state: "done", picked: "none", reason: "Fresh data matters more." });
    expect(parseBlindReply("PICK: zip\nREASON: x", d)).toMatchObject({ state: "failed" });
    expect(parseBlindReply("I would go with disk.", d)).toMatchObject({ state: "failed" });
  });

  it("runs claude with no tools and no session, outside the Klyro session's environment", async () => {
    const d = await decision();
    let seen: { program: string; args: readonly string[]; options?: RunOptions } | undefined;
    const pick = await runBlindPick(d, {
      run: async (program, args, options) => {
        seen = { program, args, ...(options !== undefined ? { options } : {}) };
        return { code: 0, stdout: claudeAnswer("PICK: disk\nREASON: Offline use matters.\n"), stderr: "" };
      },
      env: { PATH: "/bin", KLYRO_SESSION: "s", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1", HOME: "/h" },
      runtime: resolveRuntime(parseConfig({}), "claude-code", { stateDir: await tempDir() }),
      model: "sonnet",
    });
    expect(pick).toEqual({ state: "done", picked: "disk", reason: "Offline use matters." });
    expect(seen?.args).toEqual(["-p", "--safe-mode", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--model", "sonnet"]);
    expect(seen?.options?.env).toEqual({ PATH: "/bin", HOME: "/h" });
    expect(seen?.options?.input).toBe(blindPrompt(d));
  });

  it("fails with the command, its exit code and stderr's last line when the runtime's ask exits non-zero", async () => {
    const d = await decision();
    const pick = await runBlindPick(d, {
      run: async () => ({ code: 2, stdout: "", stderr: "starting\nnot signed in\n" }),
      env: { PATH: "/bin", SECRET_TOKEN: "abc123" },
      runtime: resolveRuntime(parseConfig({}), "claude-code", { stateDir: await tempDir() }),
      model: null,
    });
    expect(pick).toEqual({ state: "failed", error: "claude exited 2: not signed in" });
  });

  describe("its record", () => {
    const MARKER = "marker1132";
    const TOOK = 4_000;
    /** Posts an important decision whose texts all hold the marker, with `answer` as what Claude Code does. */
    async function post(answer: () => RunResult, prepare: (stateDir: string) => Promise<unknown> = async () => {}) {
      const { stateDir, configFile, configDir, ...rest } = await tempPaths();
      await mkdir(configDir, { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await writeFile(configFile, JSON.stringify({ inbox: { blindPickModel: "sonnet" } }));
      await prepare(stateDir);
      const clock = new FakeClock();
      const at = clock.now();
      const { inbox } = await createInbox({
        env: {},
        paths: { stateDir, configFile, configDir, ...rest },
        clock,
        run: async () => {
          clock.advance(TOOK);
          return answer();
        },
      });
      const { decision } = await inbox.post(sampleDecision({ id: `cache-${MARKER}`, important: true, question: `Which cache, ${MARKER}?` }));
      const file = askRunsFile(stateDir);
      const text = (await stat(file).catch(() => undefined))?.isFile() === true ? await readFile(file, "utf8") : "";
      expect(text).not.toContain(MARKER);
      return { pick: decision.blindPick, lines: text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as unknown), line: { at, ms: TOOK, purpose: "blind-pick", runtime: "claude-code", model: "sonnet" } };
    }
    const answered = (reply: string): RunResult => ({
      code: 0,
      stdout: JSON.stringify({ ...JSON.parse(claudeAnswer(reply)), modelUsage: { m: { inputTokens: 10, cacheCreationInputTokens: 5, cacheReadInputTokens: 20, outputTokens: 30 } } }),
      stderr: "",
    });
    const SPENT = { newInput: 15, cachedInput: 20, output: 30 };
    const GOOD = `PICK: disk\nREASON: Offline, ${MARKER}.`;
    const PICKED = { state: "done", picked: "disk", reason: `Offline, ${MARKER}.` };

    it("keeps one line with the tokens of a pick", async () => {
      const { pick, lines, line } = await post(() => answered(GOOD));
      expect(pick).toEqual(PICKED);
      expect(lines).toEqual([{ ...line, result: "ok", spent: SPENT }]);
    });

    it("keeps a failed line when the runtime fails", async () => {
      const { pick, lines, line } = await post(() => ({ code: 2, stdout: "", stderr: MARKER }));
      expect(pick).toEqual({ state: "failed", error: `claude exited 2: ${MARKER}` });
      expect(lines).toEqual([{ ...line, result: "failed" }]);
    });

    it("keeps an ok line when the reply is not in the asked form", async () => {
      const { pick, lines, line } = await post(() => answered(`I like ${MARKER}`));
      expect(pick).toEqual({ state: "failed", error: "the second agent did not answer in the asked form" });
      expect(lines).toEqual([{ ...line, result: "ok", spent: SPENT }]);
    });

    it("keeps a failed line when the ask throws, and the pick fails as before", async () => {
      const { pick, lines, line } = await post(() => {
        throw new Error(`broke on ${MARKER}`);
      });
      expect(pick).toEqual({ state: "failed", error: `broke on ${MARKER}` });
      expect(lines).toEqual([{ ...line, result: "failed" }]);
    });

    it("gives the same pick when the line cannot be written", async () => {
      const { pick, lines } = await post(() => answered(GOOD), (stateDir) => mkdir(askRunsFile(stateDir)));
      expect(pick).toEqual(PICKED);
      expect(lines).toEqual([]);
    });
  });
});

describe("decision CLI", () => {
  async function cli() {
    const paths = await tempPaths();
    let output = "";
    let failed = false;
    let input = "";
    const runs: string[] = [];
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: {},
        paths,
        run: async (program) => {
          runs.push(program);
          return { code: 0, stdout: claudeAnswer("PICK: none\nREASON: Fresh beats offline here."), stderr: "" };
        },
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock: new FakeClock(),
        stdin: async () => input,
        untilStopped: async () => {},
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return failed ? `${output}[failed]` : output;
    };
    return { klyro, runs, paths, setInput: (text: string) => (input = text) };
  }

  it("posts with a blind pick, answers from the terminal, verifies and records the action", async () => {
    const { klyro, setInput, runs } = await cli();
    setInput(JSON.stringify(sampleDecision({ id: "cache", important: true })));
    const posted = await klyro("decision", "post", "--file", "-");
    expect(posted).toContain("cache\nPosted.");
    expect(posted).toContain("Second, blind pick: none (disagrees): Fresh beats offline here.");
    expect(runs).toEqual(["claude"]);
    expect(await klyro("decision", "list")).toBe("cache  [open]  Which cache should the CLI use?\n");
    expect(await klyro("decision", "verify", "cache")).toBe("OPEN: no answer yet\n[failed]");
    await expect(klyro("decision", "acted", "cache", "disk")).rejects.toThrow(/no answer you may act on/);

    expect(await klyro("decision", "answer", "cache", "disk", "--note", "offline matters")).toBe("Answered cache: disk (Cache on disk).\n");
    expect(await klyro("decision", "verify", "cache")).toBe('ANSWERED "disk" (Cache on disk), note: offline matters\n');
    expect(await klyro("decision", "wait", "cache", "--timeout-minutes", "1")).toContain('ANSWERED "disk"');
    expect(await klyro("decision", "acted", "cache", "disk")).toBe("Recorded: cache acted on with disk.\n");
    expect(await klyro("decision", "list")).toBe("No decisions.\n");
  });

  it("refuses a terminal answer to an ask-first question, and reports bad JSON", async () => {
    const { klyro, setInput } = await cli();
    setInput(JSON.stringify(sampleDecision({ id: "deploy", askFirst: "production" })));
    await klyro("decision", "post", "--file", "-");
    await expect(klyro("decision", "answer", "deploy", "disk")).rejects.toThrow(/answer it on the inbox page/);
    setInput("{nope");
    await expect(klyro("decision", "post", "--file", "-")).rejects.toThrow(/not JSON/);
    expect(await klyro("passkey", "status")).toContain("No passkey is registered");
  });
});

describe("trust-folder decisions from the terminal", () => {
  async function cli() {
    const paths = await tempPaths();
    let output = "";
    let failed = false;
    let input = "";
    const klyro = async (...argv: string[]) => {
      output = "";
      failed = false;
      const program = buildProgram({
        env: {},
        paths,
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock: new FakeClock(),
        stdin: async () => input,
        untilStopped: async () => {},
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return failed ? `${output}[failed]` : output;
    };
    const clock = new FakeClock();
    const dir = join(paths.stateDir, "decisions");
    const store = new DecisionStore({ dir, clock });
    const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
    const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
    const key = new SoftAuthenticator("http://localhost:6767");
    await signer.register(key.register(await signer.registrationOptions()) as never);
    /** Posts as the clerk would, and answers with the owner's signature. */
    const signedTrust = async (overrides: Record<string, unknown> = {}) => {
      const { decision } = await store.post(sampleTrustDecision(overrides));
      const options = await signer.answerOptions(decision, "trust", "");
      const signature = await signer.verifyAnswer(decision, "trust", "", key.sign(options) as never);
      return store.answer(decision.posted.id, { chosen: "trust", by: "page", signature });
    };
    const file = (id: string) => join(dir, `${id}.json`);
    return { klyro, paths, store, signedTrust, file, setInput: (text: string) => (input = text) };
  }

  it("refuses to post one, and creates nothing", async () => {
    const { klyro, setInput, paths } = await cli();
    setInput(JSON.stringify(sampleTrustDecision()));
    await expect(klyro("decision", "post", "--file", "-")).rejects.toThrow(/only Klyro's clerk/);
    await expect(readdir(join(paths.stateDir, "decisions"))).rejects.toThrow(/ENOENT/);
  });

  it("refuses to mark one acted on or withdraw it", async () => {
    const { klyro, store, signedTrust } = await cli();
    await signedTrust();
    expect(await klyro("decision", "verify", "trust-w-1")).toBe('SIGNED "trust" (Trust this folder)\n');
    await expect(klyro("decision", "acted", "trust-w-1", "trust")).rejects.toThrow(/only Klyro's clerk/);
    await expect(klyro("decision", "withdraw", "trust-w-1", "--reason", "x")).rejects.toThrow(/only Klyro's clerk/);
    const after = await store.get("trust-w-1");
    expect(after.acted).toBeUndefined();
    expect(after.status).toBe("answered");
  });

  it("refuses to mark a held-finding question acted on or withdraw it", async () => {
    const { klyro, store } = await cli();
    await store.post({ ...heldFindingQuestion(), id: "finding-x-0123456789" });
    await store.answer("finding-x-0123456789", { chosen: "accept", by: "page" });
    await expect(klyro("decision", "acted", "finding-x-0123456789", "accept")).rejects.toThrow("only Klyro's clerk acts on it");
    await expect(klyro("decision", "withdraw", "finding-x-0123456789", "--reason", "x")).rejects.toThrow("only the owner in the Inbox, or Klyro's clerk, withdraws it");
    const after = await store.get("finding-x-0123456789");
    expect(after.acted).toBeUndefined();
    expect(after.status).toBe("answered");
  });

  it("refuses to mark the question to close a finished track acted on or withdraw it", async () => {
    const { klyro, store } = await cli();
    await store.post(sampleDecision({ id: "close-track-1-x", session: "clerk", kind: "approval" }));
    const chosen = (await store.get("close-track-1-x")).posted.options[0]?.id ?? "";
    await store.answer("close-track-1-x", { chosen, by: "page" });
    await expect(klyro("decision", "acted", "close-track-1-x", chosen)).rejects.toThrow("only Klyro's clerk acts on it");
    await expect(klyro("decision", "withdraw", "close-track-1-x", "--reason", "x")).rejects.toThrow("only the owner in the Inbox, or Klyro's clerk, withdraws it");
    const after = await store.get("close-track-1-x");
    expect(after.acted).toBeUndefined();
    expect(after.status).toBe("answered");
  });

  it("refuses to mark the question about a changed section acted on, to withdraw it, or to answer it unsigned", async () => {
    const { klyro, store } = await cli();
    await store.post(sampleDecision({ id: "approve-section-1", ticket: "o/r#2", session: "clerk", kind: "approval" }));
    const chosen = (await store.get("approve-section-1")).posted.options[0]?.id ?? "";
    await expect(klyro("decision", "answer", "approve-section-1", chosen)).rejects.toThrow("approve-section-1 asks about the changed approved section of o/r#2, and only a signed answer counts; answer it on the inbox page");
    await store.answer("approve-section-1", { chosen, by: "page" });
    await expect(klyro("decision", "acted", "approve-section-1", chosen)).rejects.toThrow("only Klyro's runner acts on it");
    await expect(klyro("decision", "withdraw", "approve-section-1", "--reason", "x")).rejects.toThrow("only the owner in the Inbox, or Klyro's runner, withdraws it");
    const after = await store.get("approve-section-1");
    expect([after.status, after.acted]).toEqual(["answered", undefined]);
  });

  it("refuses an answer from the terminal, even on a track that turned signatures off", async () => {
    const { klyro, store, paths } = await cli();
    const tracks = trackRegistry(paths);
    await tracks.add(parseTicketRef("o/r#1"), new Date(0));
    await tracks.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    await store.post(sampleTrustDecision());
    await expect(klyro("decision", "answer", "trust-w-1", "trust")).rejects.toThrow(/answer it on the inbox page/);
    expect((await store.get("trust-w-1")).status).toBe("open");
    // The same switch leaves a merge question unsigned.
    await store.post(sampleDecision({ id: "merge-y", askFirst: "merge" }));
    expect(await klyro("decision", "answer", "merge-y", "disk")).toContain("Answered merge-y");
  });

  it("prints NOT SIGNED for a file edited after signing, and SIGNED for one left alone", async () => {
    const { klyro, signedTrust, file, store } = await cli();
    await signedTrust();
    const original = JSON.parse(await readFile(file("trust-w-1"), "utf8"));
    for (const change of [{ folder: "/elsewhere" }, { session: "klyro-worker-other" }, { startedAt: "2026-12-10T11:30:00.000Z" }]) {
      await writeFile(file("trust-w-1"), JSON.stringify({ ...original, posted: { ...original.posted, trust: { ...original.posted.trust, ...change } } }));
      expect(await klyro("decision", "verify", "trust-w-1")).toMatch(/^NOT SIGNED .*the decision changed after signing; do not act on it\n\[failed\]$/);
    }
    await writeFile(file("trust-w-1"), JSON.stringify(original));
    expect(await klyro("decision", "verify", "trust-w-1")).toBe('SIGNED "trust" (Trust this folder)\n');
    // A replayed answer: another session's decision with this one's signed answer.
    await store.post(sampleTrustDecision({ id: "trust-w-2", trust: { ...original.posted.trust, session: "klyro-worker-o-r-3-123456" } }));
    const copy = JSON.parse(await readFile(file("trust-w-2"), "utf8"));
    await writeFile(file("trust-w-2"), JSON.stringify({ ...copy, status: "answered", answer: original.answer }));
    expect(await klyro("decision", "verify", "trust-w-2")).toMatch(/^NOT SIGNED /);
  });

  it("never prints or stores rawPosted", async () => {
    const { klyro, signedTrust, file } = await cli();
    await signedTrust();
    const shown = await klyro("decision", "show", "trust-w-1", "--json");
    expect(shown).not.toContain("rawPosted");
    expect(JSON.parse(shown)).toMatchObject({ decision: { posted: { trust: { folder: "/work/o/r/2" } } } });
    const onDisk = JSON.parse(await readFile(file("trust-w-1"), "utf8"));
    expect(onDisk).not.toHaveProperty("rawPosted");
    expect(decisionSchema.safeParse(onDisk).success).toBe(true);
  });
});

describe("batch answers to trust decisions on the page", () => {
  async function batchServer() {
    const recorded: string[] = [];
    const s = await serve({ onAnswered: (id) => recorded.push(id) });
    const key = new SoftAuthenticator(s.origin);
    const options = await s.api("/api/passkey/options", {});
    await s.api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    const post = async (id: string, n: number) =>
      (
        await s.inbox.post(
          sampleTrustDecision({ id, ticket: `o/r#${n}`, trust: { session: `klyro-worker-o-r-${n}-abcdef`, role: "worker", folder: `/work/o/r/${n}`, startedAt: "2026-12-10T11:00:00.000Z" } }),
          { clerk: true },
        )
      ).decision;
    const a = await post("trust-a", 2);
    const b = await post("trust-b", 3);
    const entries = [a, b].map((d) => ({ id: d.posted.id, digest: d.digest }));
    return { ...s, key, recorded, entries };
  }

  it("answers two trust decisions with one signature and passes each on", async () => {
    const s = await batchServer();
    const challenge = await s.api("/api/v1/decision-batch/challenge", { entries: s.entries, chosen: "trust" });
    expect(challenge.status).toBe(200);
    const unsigned = await s.api("/api/v1/decision-batch/answer", { entries: s.entries, chosen: "trust" });
    expect(unsigned.status).toBe(400);
    for (const id of ["trust-a", "trust-b"]) expect((await s.inbox.store.get(id)).status).toBe("open");

    const answered = await s.api("/api/v1/decision-batch/answer", { entries: s.entries, chosen: "trust", assertion: s.key.sign(challenge.body as { challenge: string }) });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({
      told: true,
      decisions: [
        { decision: { posted: { id: "trust-a" } }, settled: true, signature: { state: "signed" } },
        { decision: { posted: { id: "trust-b" } }, settled: true, signature: { state: "signed" } },
      ],
    });
    expect(JSON.stringify(answered.body)).not.toContain("rawPosted");
    expect(s.recorded).toEqual(["trust-a", "trust-b"]);
    expect((await s.events.read(parseTicketRef("o/r#1"))).map((e) => e.type)).toEqual(["decision-answered", "decision-answered"]);
  });

  it("refuses an assertion that cannot be read, for one answer, a batch and a role's prompt, and stores nothing", async () => {
    const s = await batchServer();
    const { decision } = await s.inbox.post(sampleDecision({ id: "deploy", askFirst: "production" }));
    for (const assertion of [{}, { response: {} }]) {
      for (const [path, body] of [
        ["/api/v1/decisions/deploy/answer", { chosen: "disk", note: "", digest: decision.digest }],
        ["/api/v1/decision-batch/answer", { entries: s.entries, chosen: "trust" }],
        ["/api/v1/roles/prompt", { role: "worker", text: "Prefer small commits." }],
      ] as const) {
        expect(await s.api(path, { ...body, assertion }), `${path} ${JSON.stringify(assertion)}`).toMatchObject({ status: 403, body: { error: "the passkey response cannot be read" } });
      }
    }
    for (const id of ["deploy", "trust-a", "trust-b"]) {
      const stored = await s.inbox.store.get(id);
      expect([stored.status, stored.answer], id).toEqual(["open", undefined]);
    }
    expect(s.recorded).toEqual([]);
    await expect(readFile(join(s.configDir, "prompts", "worker.md"), "utf8")).rejects.toThrow("ENOENT");
  });

  it("refuses an empty or too long list, and an id outside the decisions folder, before issuing a challenge", async () => {
    const s = await batchServer();
    const batchOptions = vi.spyOn(Signer.prototype, "batchOptions");
    try {
      const many = Array.from({ length: 21 }, (_, i) => ({ id: `trust-${i}`, digest: "d" }));
      expect((await s.api("/api/v1/decision-batch/challenge", { entries: many, chosen: "trust" })).status).toBe(400);
      expect((await s.api("/api/v1/decision-batch/challenge", { entries: [], chosen: "trust" })).status).toBe(400);
      const escape = [{ id: "../passkey", digest: "d" }, ...s.entries];
      const challenge = await s.api("/api/v1/decision-batch/challenge", { entries: escape, chosen: "trust" });
      expect(challenge).toMatchObject({ status: 409, body: { error: '"../passkey" is not a decision id' } });
      expect(batchOptions).not.toHaveBeenCalled();
      const answer = await s.api("/api/v1/decision-batch/answer", { entries: escape, chosen: "trust", assertion: { id: "x" } });
      expect(answer).toMatchObject({ status: 409, body: { error: '"../passkey" is not a decision id' } });
      for (const id of ["trust-a", "trust-b"]) expect((await s.inbox.store.get(id)).status).toBe("open");
      expect(s.recorded).toEqual([]);
    } finally {
      batchOptions.mockRestore();
    }
  });

  it("passes on no answer when a write fails partway", async () => {
    const s = await batchServer();
    const challenge = await s.api("/api/v1/decision-batch/challenge", { entries: s.entries, chosen: "trust" });
    Object.assign(disk, { failOn: 2, writes: 0 });
    let answer;
    try {
      answer = await s.api("/api/v1/decision-batch/answer", { entries: s.entries, chosen: "trust", assertion: s.key.sign(challenge.body as { challenge: string }) });
    } finally {
      Object.assign(disk, { failOn: 0, writes: 0 });
    }
    expect(answer.status).toBe(500);
    expect(s.recorded).toEqual([]);
    expect(await s.events.read(parseTicketRef("o/r#1"))).toEqual([]);
    expect((await s.inbox.store.get("trust-a")).status).toBe("answered");
    expect((await s.inbox.store.get("trust-b")).status).toBe("open");
  });
});

describe("guard for decisions", () => {
  it.each([
    ["klyro decision answer cache disk", "manager"],
    ["klyro passkey remove", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/decisions/cache/answer -d '{}'", "manager"],
    ["curl http://localhost:6767/api/passkey/options", "worker"],
    ["klyro decision post --file d.json", "worker"],
    // A worker asks its manager; decisions are the manager's.
    ["klyro decision wait cache", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' -H 'Origin: http://localhost:6767' http://localhost:6767/api/settings -d '{}'", "manager"],
    // The Health page and the admin sections of Settings are the owner's too.
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/config -d '{\"key\":\"sessions.sandbox.enabled\",\"value\":\"false\"}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/action -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/sign -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/passkey/replace -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/admin/remote/enroll -d '{}'", "worker"],
    ["xh POST localhost:6767/api/health/run action=uninstall X-Klyro:1", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/v1/health/run -d '{\"action\":\"install\"}'", "triage"],
    // The owner's actions on the page are the owner's too.
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tracks/add -d '{\"issue\":\"o/r#1\"}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/v1/tracks/remove -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/start -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/stop -d '{}'", "worker"],
    ["xh POST localhost:6767/api/sessions/send session=w text=hi X-Klyro:1", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/choose -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/sessions/peek -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/status -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/claim -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/tickets/approve-merge -d '{}'", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/decisions/cache/withdraw -d '{}'", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/jobs/runner -d '{}'", "manager"],
    ["wget --post-data '{}' http://localhost:6767/api/jobs/clerk", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/away -d '{\"on\":true}'", "triage"],
    // A shell separator straight after the URL still names the route.
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/v1/sessions/send|cat", "worker"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/sessions/choose;echo", "manager"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/away&&echo", "triage"],
    ["curl -X POST -H 'X-Klyro: 1' -d '{}' localhost:6767/api/sessions/peek>out", "worker"],
  ])("refuses %s (%s)", (command, role) => {
    expect(guardBash(command, role)).toBeDefined();
  });

  it.each(["worker", "manager", "triage"])("refuses a %s promoting or dismissing a finding through the page's routes", (role) => {
    for (const command of [
      "curl -X POST -H 'X-Klyro: 1' http://localhost:6767/api/findings/promote -d '{}'",
      "wget --post-data '{}' http://localhost:6767/api/v1/findings/dismiss",
    ]) {
      expect(guardBash(command, role), command).toContain("tickets, findings, jobs and away mode");
    }
  });

  it.each(["worker", "manager", "triage"])("refuses a %s retiring a memory fact through the page's route, and lets it read the list", (role) => {
    for (const command of [
      "curl -X POST -H 'X-Klyro: 1' -H 'Origin: http://localhost:6767' http://localhost:6767/api/memory/forget -d '{}'",
      "wget --post-data '{}' http://localhost:6767/api/v1/memory/forget",
      "curl -X POST -d '{}' localhost:6767/api/memory/forget;echo",
    ]) {
      expect(guardBash(command, role), command).toContain("retires repo memory facts");
    }
    expect(guardBash("curl -s http://localhost:6767/api/memory -H 'X-Klyro: 1'", role)).toBeUndefined();
  });

  it.each([
    ["klyro decision post --file d.json", "manager"],
    ["klyro decision wait cache", "manager"],
    ["klyro decision acted cache disk", "manager"],
    ["curl -s http://localhost:6767/api/decisions -H 'X-Klyro: 1'", "manager"],
    ["curl -s http://localhost:6767/api/health", "manager"],
    ["curl -s http://localhost:6767/api/sessions -H 'X-Klyro: 1'", "manager"],
    ["curl -s http://localhost:6767/api/sessions/stop-1/screen -H 'X-Klyro: 1'", "manager"],
    ["curl -s 'http://localhost:6767/api/v1/sessions/away/screen?ansi=1' -H 'X-Klyro: 1'", "worker"],
  ])("allows %s (%s)", (command, role) => {
    expect(guardBash(command, role)).toBeUndefined();
  });

  it("serves the Updates view and starts an update, refusing one the service refuses", async () => {
    const view = { behind: 1, available: [], installed: [], unlisted: 1, log: [] };
    let starts = 0;
    let refuse = false;
    const updates = {
      view: async () => view,
      check: async () => ({ ...view, fetchedAt: "2026-12-10T12:00:00.000Z" }),
      start: async () => {
        if (refuse) throw new UpdateRefused("an update is already running");
        starts += 1;
        return view;
      },
    } as unknown as UpdatesService;
    const { api } = await serve({ updates });
    expect(await api("/api/updates")).toMatchObject({ status: 200, body: view });
    expect(await api("/api/updates/check", {})).toMatchObject({ status: 200, body: { fetchedAt: "2026-12-10T12:00:00.000Z" } });
    expect((await api("/api/updates/run", {})).status).toBe(202);
    expect(starts).toBe(1);
    refuse = true;
    expect(await api("/api/updates/run", {})).toMatchObject({ status: 409, body: { error: "an update is already running" } });
    expect((await api("/api/updates/run", { force: true })).status).toBe(400);
    expect(starts).toBe(1);
  });

  it("has no memory digest route when the server has no admin service", async () => {
    const { api } = await serve();
    expect((await api("/api/improve/memory-digest")).status).toBe(404);
  });

  it("has no Memory routes when the server has no admin service", async () => {
    const { api } = await serve();
    expect((await api("/api/v1/memory")).status).toBe(404);
    expect((await api("/api/v1/memory/forget", { repo: "o/r", id: "M-000001", reason: "gone" })).status).toBe(404);
  });

  it("has no Updates routes when the server has no updates service", async () => {
    const { api } = await serve();
    expect((await api("/api/updates")).status).toBe(404);
  });

  it("shows each role, sets a helper agent's model, and needs the passkey for a prompt change once one is registered", async () => {
    const { api, origin, configFile, configDir, dir } = await serve();
    const listed = await api("/api/roles");
    const names = (listed.body.roles as Array<{ name: string; kind: string }>).map((r) => r.name);
    expect(names.slice(0, 4)).toEqual(["manager", "worker", "triage", "track-author"]);
    expect(names).toContain("klyro-lookup");
    expect(listed.body).toMatchObject({ maxAdditions: 4000, passkey: false });

    const set = await api("/api/roles", { kind: "set", role: "klyro-lookup", key: "model", value: "sonnet" });
    expect(set.body.command).toBe("klyro role set klyro-lookup model sonnet");
    expect(JSON.parse(await readFile(configFile, "utf8"))).toMatchObject({ sessions: { agents: { "klyro-lookup": "sonnet" } } });
    expect((await api("/api/roles", { kind: "set", role: "klyro-lookup", key: "model", value: "gpt" })).status).toBe(400);
    expect((await api("/api/roles", { kind: "set", role: "../../etc", key: "model", value: "opus" })).status).toBe(400);

    // No passkey yet: the page's own confirmation is the check.
    const saved = await api("/api/roles/prompt", { role: "worker", text: "Prefer small commits." });
    expect(saved.body).toMatchObject({ command: "klyro role prompt worker --file <file>", added: 21, removed: 0 });
    expect(await readFile(join(configDir, "prompts", "worker.md"), "utf8")).toBe("Prefer small commits.\n");
    expect((await api("/api/roles/prompt", { role: "worker", text: "x\u0007" })).status).toBe(400);
    expect((await api("/api/roles/prompt", { role: "worker", text: "x".repeat(4001) })).status).toBe(400);
    // The log keeps the size of the change, never the text.
    const log = await readFile(join(dir, "settings.log"), "utf8");
    expect(log).toContain("+21/-0 characters");
    expect(log).not.toContain("small commits");

    const key = new SoftAuthenticator(origin);
    const options = await api("/api/passkey/options", {});
    await api("/api/passkey/register", { response: key.register(options.body as { challenge: string }) });
    expect((await api("/api/roles/prompt", { role: "worker", text: "Prefer large commits." })).status).toBe(403);
    const other = await api("/api/roles/prompt/challenge", { role: "manager", text: "Prefer large commits." });
    expect((await api("/api/roles/prompt", { role: "worker", text: "Prefer large commits.", assertion: key.sign(other.body as { challenge: string }) })).status).toBe(403);
    const challenge = await api("/api/roles/prompt/challenge", { role: "worker", text: "" });
    const assertion = key.sign(challenge.body as { challenge: string });
    const cleared = await api("/api/roles/prompt", { role: "worker", text: "", assertion });
    expect(cleared.body).toMatchObject({ command: "klyro role prompt worker --clear", added: 0, removed: 21 });
    // The track author's additions need the same signature.
    const author = { role: "track-author", text: "Plan small issues." };
    expect((await api("/api/roles/prompt", author)).status).toBe(403);
    const authorChallenge = await api("/api/roles/prompt/challenge", author);
    expect((await api("/api/roles/prompt", { ...author, assertion: key.sign(authorChallenge.body as { challenge: string }) })).status).toBe(200);
    expect(await readFile(join(configDir, "prompts", "track-author.md"), "utf8")).toBe("Plan small issues.\n");
    // A signature is good for one change only.
    expect((await api("/api/roles/prompt", { role: "worker", text: "", assertion })).status).toBe(403);
  });
});

describe("API v1 on the localhost page", () => {
  it("answers under /api/v1 as under /api, in the shapes the OpenAPI document gives", async () => {
    const { api, inbox } = await serve();
    await inbox.post(sampleDecision({ id: "cache" }));
    const decisions = await api("/api/v1/decisions");
    expect(decisions.status).toBe(200);
    expect(decisionsSchema.parse(decisions.body)).toEqual((await api("/api/decisions")).body);
    const related = [
      { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
      { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
      { kind: "change", label: "PR", missing: "no PR named" },
    ];
    expect(decisionsSchema.parse(decisions.body).decisions[0]?.related).toEqual(related);
    await inbox.store.withdraw("cache", "no longer needed");
    const all = await api("/api/v1/decisions?all=1");
    expect(decisionsSchema.parse(all.body).decisions.find((d) => d.decision.posted.id === "cache")?.related).toEqual(related);
    settingsSchema.parse((await api("/api/v1/settings")).body);
    shippedSchema.parse((await api("/api/v1/shipped")).body);
    const doc = await api("/api/v1/openapi.json");
    expect(doc.body).toMatchObject({ openapi: "3.1.0" });
    // Signing an action is for the Tailscale page; the localhost page changes settings as it always did.
    expect((await api("/api/v1/sign/challenge", { action: { kind: "update" } })).status).toBe(404);
    expect((await api("/api/v1/passkey/options", { code: "ABCDE-FGHJK" })).status).toBe(400);
    expect((await api("/api/v1/events")).status).toBe(404);
  });

  it("answers the settings help catalogue with X-Klyro: 1, and refuses a call without it", async () => {
    const { api } = await serve();
    const help = await api("/api/v1/settings/help");
    expect(help.status).toBe(200);
    expect(settingsHelpSchema.parse(help.body)).toEqual(SETTINGS_HELP);
    expect(help.body["track.autoMerge"]).toMatchObject({ risk: "high", confirm: { value: true } });
    expect((await api("/api/v1/settings/help", undefined, { "X-Klyro": "" })).status).toBe(403);
  });

  it("shows sessions.worker.small in the worker's settings", async () => {
    const { api, configFile } = await serve();
    await writeFile(configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: false }, sessions: { worker: { model: "opus", small: { model: "haiku" } } } }));
    const body = settingsSchema.parse((await api("/api/v1/settings")).body);
    expect(body.settings.worker).toEqual({
      runtime: null,
      allowPreviewRuntime: false,
      model: "opus",
      effort: null,
      autoCompactPercent: null,
      remoteControl: "off",
      choices: { runtime: "claude-code", models: ["haiku", "sonnet", "opus", "fable"], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], autoCompact: true, remoteControl: true },
      small: { model: "haiku", effort: null },
    });
  });

  it("sets and clears sessions.worker.small's model and effort, and only those", async () => {
    const { api, configFile, dir } = await serve();
    const set = (key: string, value: string) => api("/api/settings", { kind: "config", key, value });
    const changed = await set("sessions.worker.small.model", "haiku");
    expect(changed).toMatchObject({ status: 200, body: { command: "klyro config set sessions.worker.small.model haiku", settings: { settings: { worker: { small: { model: "haiku" } } } } } });
    expect((await set("sessions.worker.small.autoCompactPercent", "40")).status).toBe(400);

    const log = join(dir, "settings.log");
    const before = [await readFile(configFile, "utf8"), await readFile(log, "utf8")];
    expect((await set("sessions.worker.small.effort", "bogus")).status).toBe(400);
    expect([await readFile(configFile, "utf8"), await readFile(log, "utf8")]).toEqual(before);

    await writeFile(configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: false }, sessions: { worker: { model: "opus", small: { model: "haiku" } } } }));
    const cleared = await set("sessions.worker.small.model", "null");
    expect(cleared.status).toBe(200);
    const view = settingsSchema.parse(cleared.body.settings);
    expect(view.settings.worker.small.model).toBeNull();
    expect(view.settings.worker.model).toBe("opus");
  });

  it("streams live events as text/event-stream", async () => {
    const { server } = await serve({ feed: true });
    const first = await new Promise<{ status: number; type: string; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, path: "/api/v1/events", headers: { Host: `localhost:${server.port}`, "X-Klyro": "1" } }, (res) => {
        res.setEncoding("utf8");
        res.once("data", (chunk: string) => {
          resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), text: chunk });
          req.destroy();
        });
      });
      req.on("error", (error) => ((error as NodeJS.ErrnoException).code === "ECONNRESET" ? undefined : reject(error)));
      req.end();
    });
    expect(first).toEqual({ status: 200, type: "text/event-stream; charset=utf-8", text: "retry: 5000\n\n" });
  });
});
