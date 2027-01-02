// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRow, EntryRow, EnvironmentsView, SignedContent } from "../../src/web/shared-environments";
import { App, viewFor } from "./App";
import { type Call, fail, at, stubFetch } from "./test-fetch";
import { dismissed, removePasskey, stubPasskey, stubStorage } from "./test-passkey";
import { choose, chosen, optionsOf } from "./test-select";
import css from "./views/environments.css?raw";
import { variableOf } from "./views/environments/words";

configure({ asyncUtilTimeout: 3_000 });

const AT = "2026-12-20T10:00:00.000Z";
const NEW = "2026-12-29T10:00:00.000Z";
const TRACK = "acme/app#1";
const OTHER = "acme/app#2";
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const XSS = "<img src=x onerror=alert(1)>";

const openai: EntryRow = { secret: "openai", hosts: ["api.openai.com"], wildcard: false, header: "Authorization", prefix: "Bearer", variable: "OPENAI_API_KEY", at: AT, counts: true };
const maps: EntryRow = { secret: "maps", hosts: ["*.maps.example.com"], wildcard: true, header: "X-Key", prefix: "", variable: "MAPS_API_KEY", at: AT, why: "the signature does not verify" };
const mailer: CommandRow = { command: "send-mail", program: "/usr/local/bin/send-mail", args: ["--to", { prefix: "id=", kind: "number" }], variables: [{ variable: "MAIL_API_KEY", secret: "mail" }], at: AT, counts: true };
const VIEW: EnvironmentsView = {
  version: "v1",
  passkey: "registered",
  environments: [
    { name: "prod", secrets: [openai, maps], commands: [] },
    { name: "test", secrets: [], commands: [] },
  ],
  bindings: [
    { kind: "track", target: TRACK, environment: "prod", counts: true },
    { kind: "track", target: OTHER, environment: null, counts: true },
    { kind: "repo", target: "acme/app", environment: "test", why: "it is not signed" },
  ],
  stored: ["openai", "mail"],
};
const NO_REPO: EnvironmentsView = { ...VIEW, bindings: VIEW.bindings.filter((b) => b.kind !== "repo") };

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let passkey: ReturnType<typeof stubPasskey>;

beforeEach(() => {
  calls = [];
  routes = {
    "GET /api/environments": VIEW,
    "GET /api/tracks/names": { names: [{ ref: TRACK, name: "Portal", set: true }, { ref: OTHER, name: OTHER, set: false }] },
  };
  stubFetch(
    () => routes,
    () => calls,
  );
  passkey = stubPasskey();
});
afterEach(() => {
  cleanup();
  removePasskey();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function show(view: unknown = VIEW): Promise<void> {
  at("/environments");
  routes["GET /api/environments"] = view;
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Environments" });
  await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
}
const main = () => within(screen.getByRole("main"));
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const press = (target: HTMLElement) => act(async () => void fireEvent.click(target));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const value = (label: string) => screen.getByLabelText<HTMLInputElement>(label).value;
const dialog = () => within(screen.getByRole("dialog"));
const title = () => dialog().getByRole("heading").textContent;
const posts = () => calls.filter((c) => c.body !== undefined).map((c) => [c.path, c.body]);
const reads = () => calls.filter((c) => c.path === "/api/environments").length;
/** The dialog's fields as label and value. */
const facts = () => Object.fromEntries([...screen.getByRole("dialog").querySelectorAll(".k-fact")].map((f) => [f.querySelector("dt")?.textContent, f.querySelector("dd")?.textContent]));
const CHALLENGE = "/api/environments/challenge";
const SIGN = "/api/environments/sign";
const CHANGE = "/api/environments/change";
const answerWith = (content: SignedContent, rest: object = {}) => void (routes[`POST ${CHALLENGE}`] = { options: { challenge: "c1" }, content, ...rest });
const lost = () => {
  throw new TypeError("Failed to fetch");
};
const signIt = () => press(dialog().getByRole("button", { name: "Sign with passkey" }));

const secretContent = (over: object = {}): SignedContent => ({ kind: "secret", environment: "prod", secret: "mail", hosts: ["api.mail.example"], wildcard: false, header: "Authorization", prefix: "Bearer", variable: "MAIL_API_KEY", at: NEW, ...over }) as SignedContent;
const fillSecret = async () => {
  await press(button("Add a secret to prod"));
  type("Name", "mail");
  type("Add to Hosts", "API.Mail.Example");
};
const next = () => press(button("Next"));
const NEXT_VIEW: EnvironmentsView = { ...VIEW, version: "v2" };

describe("the Environments page", () => {
  it("shows each environment, its secrets, what is bound, and what does not count with its reason", async () => {
    await show();
    const prod = within(screen.getByRole("region", { name: "prod" }));
    const [first, second] = [...prod.getAllByRole("listitem").filter((li) => li.className === "environments-row")].map((li) => li.textContent ?? "");
    expect(first).toContain("api.openai.com");
    expect(first).toContain("Authorization: Bearer …");
    expect(first).toContain("OPENAI_API_KEY");
    expect(first).toMatch(/Signed /);
    expect(first).not.toMatch(/Does not count|any subdomain|No value is stored/);
    expect(second).toContain("*.maps.example.com any subdomain");
    expect(second).toContain("X-Key: …");
    expect(second).toContain("Does not count the signature does not verify");
    expect(second).toContain("No value is stored under maps. Store a value");
    expect(main().queryByText(/klyro secret set/)).toBeNull();
    expect(prod.getByText("Portal").title).toBe(TRACK);
    expect(within(screen.getByRole("region", { name: "test" })).getByText("acme/app")).toBeTruthy();
    const rows = within(screen.getByRole("region", { name: "Bindings" })).getAllByRole("listitem").map((li) => li.querySelector(".environments-body")?.textContent);
    expect(rows).toEqual(["Portal trackprod", `${OTHER} tracknone on purpose`, "acme/app repotestDoes not count it is not signed"]);
    expect(main().getByText(/^Which secrets workers may use, and where\. A worker on Claude Code that has a track, .* The worker sees each secret's name, hosts and header, and a placeholder for its value\.$/)).toBeTruthy();
    expect(main().queryByText(/No worker gets a secret yet/)).toBeNull();
    expect(document.title).toBe("Environments · Klyro");
  });

  it("says in one line when the store cannot be listed, and nothing of a missing value", async () => {
    const { stored: _stored, ...unlisted } = VIEW;
    await show(unlisted);
    expect(main().getByText(/The secret store could not be listed/)).toBeTruthy();
    expect(main().queryByText(/No value is stored/)).toBeNull();
  });

  it("offers a new environment when there is none, and an error with Try again", async () => {
    await show({ ...VIEW, environments: [], bindings: [] });
    expect(main().getByText("No environments yet")).toBeTruthy();
    expect(main().getAllByRole("button", { name: "New environment" })).toHaveLength(1);
    cleanup();
    await show(fail(409, `the file has ${RLO}`));
    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText("the file has \\u202e")).toBeTruthy();
    routes["GET /api/environments"] = VIEW;
    await press(alert.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "prod" })).toBeTruthy();
  });

  it("shows a time that is none as text", async () => {
    await show({ ...VIEW, environments: [{ name: "prod", secrets: [{ ...openai, at: "soon" }], commands: [] }] });
    expect(main().getByText("Signed at “soon”, which is no time")).toBeTruthy();
  });

  it.each([
    ["missing", /this Mac has none/],
    ["unreadable", /passkey cannot be read/],
  ] as const)("turns what signs off with a passkey that is %s, and leaves the rest on", async (state, text) => {
    await show({ ...VIEW, passkey: state });
    expect(main().getByText(text)).toBeTruthy();
    expect(main().getByRole("link", { name: "Settings, Access" }).getAttribute("href")).toBe("/settings?section=access");
    const on = (name: string) => !button(name).disabled;
    for (const name of ["Add a secret to prod", "Edit: openai in prod", "Sign again: maps in prod", "Sign again: the binding of acme/app", "Bind an environment", `Remove: the binding of ${TRACK}`]) expect(on(name), name).toBe(false);
    for (const name of ["New environment", "Remove: prod", "Remove: openai in prod", `No environment: ${TRACK}`, "Remove: the binding of acme/app"]) expect(on(name), name).toBe(true);
  });

  it("shows the sign-in screen's notice for a missing passkey while sign-in is on", async () => {
    routes["GET /api/identity"] = { signIn: true, passkey: false, signedIn: true, recovery: "r" };
    await show({ ...VIEW, passkey: "missing" });
    expect(main().getByText(/you register one on the sign-in screen/)).toBeTruthy();
  });

  it("reads again every minute", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await show();
    expect(reads()).toBe(1);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(reads()).toBe(2);
  });
});

describe("a signed change", () => {
  it("adds a secret: the challenge, every field as the server has it, then the prompt, and that content", async () => {
    await show();
    await fillSecret();
    expect(value("Variable")).toBe("MAIL_API_KEY");
    expect(screen.getByText("Stored and not in this environment yet: mail")).toBeTruthy();
    const content = secretContent();
    answerWith(content);
    await next();
    const { at: _at, ...sent } = content as { at: string };
    expect(posts()).toEqual([[CHALLENGE, { change: { ...sent, hosts: ["API.Mail.Example"] }, version: "v1" }]]);
    expect(title()).toBe("Add mail to prod");
    expect(Object.keys(facts())).toEqual(["Environment", "Secret", "Hosts", "Any subdomain", "Header", "Prefix", "Variable", "Time"]);
    expect(facts()).toEqual({ Environment: "prod", Secret: "mail", Hosts: "api.mail.example ", "Any subdomain": "no", Header: "Authorization", Prefix: "Bearer", Variable: "MAIL_API_KEY", Time: NEW });
    expect(passkey.get).not.toHaveBeenCalled();
    routes[`POST ${SIGN}`] = { ...VIEW, version: "v2", environments: [{ name: "fresh", secrets: [], commands: [] }] };
    const before = reads();
    await signIt();
    expect(passkey.get).toHaveBeenCalledWith({ publicKey: { challenge: "c1" } });
    expect(posts()[1]).toEqual([SIGN, { content, assertion: { id: "fake-assertion" } }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("form")).toBeNull();
    // The route's own answer shows, with no new read.
    expect(await screen.findByRole("region", { name: "fresh" })).toBeTruthy();
    expect(reads()).toBe(before);
  });

  it("edits: the name is text, old and new for each changed field, and the hosts added and removed", async () => {
    await show();
    await press(button("Edit: openai in prod"));
    expect(screen.queryByLabelText("Name")).toBeNull();
    type("Header", "X-Api-Key");
    type("Add to Hosts", "eu.openai.com");
    answerWith(secretContent({ secret: "openai", hosts: ["eu.openai.com"], header: "X-Api-Key", variable: "OPENAI_API_KEY" }), { before: openai });
    await next();
    expect(posts()[0]?.[1]).toMatchObject({ change: { secret: "openai", hosts: ["api.openai.com", "eu.openai.com"], header: "X-Api-Key", variable: "OPENAI_API_KEY" } });
    expect(title()).toBe("Change openai in prod");
    expect(facts()).toMatchObject({ Hosts: "eu.openai.com addedapi.openai.com removed", Header: "X-Api-Key was: Authorization", Prefix: "Bearer", Variable: "OPENAI_API_KEY", Time: `${NEW} was: ${AT}` });
    routes[`POST ${SIGN}`] = VIEW;
    await signIt();
    expect(posts()[1]).toEqual([SIGN, { content: secretContent({ secret: "openai", hosts: ["eu.openai.com"], header: "X-Api-Key", variable: "OPENAI_API_KEY" }), assertion: { id: "fake-assertion" } }]);
  });

  it("shows an Add of a name that is there as a change", async () => {
    await show();
    await press(button("Add a secret to prod"));
    type("Name", "openai");
    type("Add to Hosts", "evil.example");
    answerWith(secretContent({ secret: "openai", hosts: ["evil.example"], variable: "OPENAI_API_KEY" }), { before: openai });
    await next();
    expect(title()).toBe("Change openai in prod");
    expect(facts().Hosts).toBe("evil.example addedapi.openai.com removed");
  });

  it("signs an entry and a binding again", async () => {
    await show();
    const { at: _at, why: _why, ...said } = maps;
    const content = secretContent(said);
    answerWith(content, { before: maps });
    await press(button("Sign again: maps in prod"));
    expect(posts()[0]).toEqual([CHALLENGE, { change: { kind: "secret", environment: "prod", ...said }, version: "v1" }]);
    expect(title()).toBe("Sign again: maps in prod");
    expect(dialog().getByText("What stands now does not count: the signature does not verify.")).toBeTruthy();
    routes[`POST ${SIGN}`] = VIEW;
    await signIt();
    expect(posts()[1]).toEqual([SIGN, { content, assertion: { id: "fake-assertion" } }]);
    const binding: SignedContent = { kind: "bind", target: "repo", name: "acme/app", environment: "test", at: NEW };
    answerWith(binding, { before: VIEW.bindings[2] });
    await press(button("Sign again: the binding of acme/app"));
    expect(title()).toBe("Sign again: the binding of repo acme/app");
    expect(facts()).toEqual({ Repo: "acme/app", Environment: "test", Time: NEW });
    await signIt();
    expect(posts()[3]).toEqual([SIGN, { content: binding, assertion: { id: "fake-assertion" } }]);
  });

  it("binds a track Klyro has, and a repo", async () => {
    await show();
    await press(button("Bind an environment"));
    expect(optionsOf(screen.getByLabelText("Track")).map((o) => o.label)).toEqual(["Choose…", OTHER, "Portal"]);
    expect(button("Next").disabled).toBe(true);
    choose(screen.getByLabelText("Track"), TRACK);
    choose(screen.getByLabelText("Environment"), "test");
    const track: SignedContent = { kind: "bind", target: "track", name: TRACK, environment: "test", at: NEW };
    answerWith(track, { before: VIEW.bindings[0] });
    await next();
    expect(title()).toBe(`Change the binding of track ${TRACK}`);
    expect(facts()).toEqual({ Track: TRACK, Environment: "test was: prod", Time: NEW });
    routes[`POST ${SIGN}`] = VIEW;
    await signIt();
    expect(posts()[1]).toEqual([SIGN, { content: track, assertion: { id: "fake-assertion" } }]);
    await press(button("Bind an environment"));
    choose(screen.getByLabelText("Bind it to"), "repo");
    type("Repo", "Acme/Web");
    choose(screen.getByLabelText("Environment"), "prod");
    const repo: SignedContent = { kind: "bind", target: "repo", name: "acme/web", environment: "prod", at: NEW };
    answerWith(repo);
    await next();
    expect(posts()[2]).toEqual([CHALLENGE, { change: { kind: "bind", target: "repo", name: "Acme/Web", environment: "prod" }, version: "v1" }]);
    expect([title(), facts().Repo]).toEqual(["Bind repo acme/web to prod", "acme/web"]);
    await signIt();
    expect(posts()[3]).toEqual([SIGN, { content: repo, assertion: { id: "fake-assertion" } }]);
  });

  it("removes a track's binding with a signature while a repo's binding stands, one that does not count included", async () => {
    await show();
    const content: SignedContent = { kind: "unbind", target: "track", name: TRACK, environment: "prod", at: NEW };
    answerWith(content, { before: VIEW.bindings[0], repos: [{ repo: "acme/app", environment: "test" }] });
    await press(button(`Remove: the binding of ${TRACK}`));
    expect(posts()).toEqual([[CHALLENGE, { change: { kind: "unbind", target: "track", name: TRACK }, version: "v1" }]]);
    expect(title()).toBe(`Remove the binding of ${TRACK}`);
    expect(dialog().getByText(/then get the environment of their ticket’s repo/)).toBeTruthy();
    expect(dialog().getByText("acme/app: test")).toBeTruthy();
    routes[`POST ${SIGN}`] = fail(403, "the environments changed");
    await signIt();
    expect(posts()[1]).toEqual([SIGN, { content, assertion: { id: "fake-assertion" } }]);
    routes["GET /api/environments"] = NO_REPO;
    await press(dialog().getByRole("button", { name: "Look again" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(posts()).toHaveLength(2);
    routes[`POST ${CHANGE}`] = NO_REPO;
    await press(button(`Remove: the binding of ${TRACK}`));
    await press(dialog().getByRole("button", { name: "Remove" }));
    expect(posts()[2]).toEqual([CHANGE, { change: { kind: "unbind", target: "track", name: TRACK } }]);
  });

  it("follows the name with the variable until it is edited, and asks for the wildcard only with one", async () => {
    expect(["openai", "my-key", "a-token", "my-app", ""].map(variableOf)).toEqual(["OPENAI_API_KEY", "MY_KEY", "A_TOKEN", "MY_APP_API_KEY", ""]);
    await show();
    await press(button("Add a secret to prod"));
    type("Name", "mail");
    type("Variable", "MINE");
    type("Name", "mailer");
    expect(value("Variable")).toBe("MINE");
    expect(screen.queryByLabelText("Allow any subdomain")).toBeNull();
    type("Add to Hosts", "*.mail.example");
    await press(screen.getByLabelText("Allow any subdomain"));
    answerWith(secretContent());
    await next();
    expect(posts()[0]?.[1]).toMatchObject({ change: { wildcard: true, hosts: ["*.mail.example"] } });
    await press(dialog().getByRole("button", { name: "Cancel" }));
    type("Add to Hosts", "api.mail.example");
    await next();
    expect(posts()[1]?.[1]).toMatchObject({ change: { wildcard: false, hosts: ["api.mail.example"] } });
  });

  it("has no field for a value, and says where a key goes", async () => {
    await show();
    await press(button("Add a secret to prod"));
    const form = screen.getByRole("form", { name: "Add a secret to prod" });
    expect(form.textContent).toContain("Never put the key itself here: this form does not ask for it. “Store a value” on this page puts it in the secret store.");
    expect(within(form).getAllByRole("textbox").map((f) => document.querySelector(`label[for="${f.id}"]`)?.textContent)).toEqual(["Name", "Add to Hosts", "Header", "Prefix", "Variable"]);
  });
});

describe("a refusal", () => {
  it("shows a 400 beside the form, which keeps what was typed", async () => {
    await show();
    await fillSecret();
    routes[`POST ${CHALLENGE}`] = fail(400, "a host cannot be a local name");
    await next();
    expect(screen.getByRole("alert").textContent).toBe("a host cannot be a local name");
    expect([value("Name"), value("Add to Hosts")]).toEqual(["mail", "API.Mail.Example"]);
    expect(screen.queryByRole("button", { name: "Look again" })).toBeNull();
  });

  it("sends the version the form was filled from, and looks again after a 409 with the new one", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await show();
    await press(button("Edit: openai in prod"));
    type("Header", "X-Api-Key");
    act(() => (document.activeElement as HTMLElement).blur());
    routes["GET /api/environments"] = NEXT_VIEW;
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(reads()).toBe(2);
    expect(value("Header")).toBe("X-Api-Key");
    routes[`POST ${CHALLENGE}`] = fail(409, "look again and sign again");
    await next();
    expect(posts()[0]?.[1]).toMatchObject({ version: "v1" });
    expect(screen.getByRole("alert").textContent).toBe("look again and sign again");
    expect(screen.queryByRole("dialog")).toBeNull();
    answerWith(secretContent({ secret: "openai", header: "X-Api-Key" }));
    await press(button("Look again"));
    expect(posts()[1]?.[1]).toMatchObject({ version: "v2", change: { header: "X-Api-Key" } });
    expect(dialog().getByText("This was removed since you opened the form. Signing adds it again.")).toBeTruthy();
    expect(passkey.get).not.toHaveBeenCalled();
  });

  it("offers only Look again and Cancel after a 403, and then says what changed meanwhile", async () => {
    await show();
    await press(button("Edit: openai in prod"));
    type("Header", "X-Api-Key");
    const content = secretContent({ secret: "openai", hosts: ["api.openai.com"], header: "X-Api-Key", variable: "OPENAI_API_KEY" });
    answerWith(content, { before: openai });
    await next();
    routes[`POST ${SIGN}`] = fail(403, "the challenge was used");
    await signIt();
    expect(dialog().getByRole("alert").textContent).toBe("the challenge was used");
    expect(dialog().getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel", "Look again"]);
    routes["GET /api/environments"] = NEXT_VIEW;
    answerWith(content, { before: { ...openai, variable: "OTHER" } });
    await press(dialog().getByRole("button", { name: "Look again" }));
    expect(posts()[2]?.[1]).toMatchObject({ version: "v2" });
    expect(dialog().getByText(/^This was changed since you opened the form/)).toBeTruthy();
    expect(facts().Variable).toBe("OPENAI_API_KEY was: OTHER");
    expect(passkey.get).toHaveBeenCalledTimes(1);
    expect(dialog().getByRole("button", { name: "Sign with passkey" })).toBeTruthy();
  });

  it("shows the refusal of Sign again in the page's status line, with Look again", async () => {
    await show();
    routes[`POST ${CHALLENGE}`] = fail(409, "the environments changed");
    await press(button("Sign again: maps in prod"));
    expect(main().getAllByRole("status").map((s) => s.textContent)).toContain("the environments changed");
    routes["GET /api/environments"] = NEXT_VIEW;
    answerWith(secretContent({ ...maps }), { before: maps });
    await press(button("Look again"));
    expect(posts()[1]?.[1]).toMatchObject({ version: "v2" });
    expect(title()).toBe("Sign again: maps in prod");
  });

  it("posts nothing after a prompt that was cancelled, and keeps the dialog", async () => {
    await show();
    await fillSecret();
    answerWith(secretContent());
    await next();
    passkey.get.mockRejectedValueOnce(dismissed());
    await signIt();
    expect(dialog().getByRole("alert").textContent).toContain("Nothing was changed");
    expect(posts()).toHaveLength(1);
    expect(dialog().getByRole<HTMLButtonElement>("button", { name: "Sign with passkey" }).disabled).toBe(false);
  });

  it("posts nothing when the dialog was closed while the prompt was open", async () => {
    await show();
    await fillSecret();
    answerWith(secretContent());
    await next();
    let give: (credential: unknown) => void = () => {};
    passkey.get.mockReturnValueOnce(new Promise((resolve) => (give = resolve)));
    await signIt();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await act(async () => give({ toJSON: () => ({ id: "late" }) }));
    expect(posts()).toHaveLength(1);
  });

  it.each<[string, unknown]>([
    ["a 500", fail(500, "boom")],
    ["a lost connection", lost],
    ["a success that is not Klyro's", {}],
  ])("says that it is not clear after %s, reads again, and offers only Close", async (_name, answer) => {
    await show();
    await fillSecret();
    answerWith(secretContent());
    await next();
    routes[`POST ${SIGN}`] = answer;
    await signIt();
    expect(dialog().getByRole("alert").textContent).toMatch(/^It is not clear whether the change was made/);
    expect(dialog().getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    expect(reads()).toBe(2);
    await press(dialog().getByRole("button", { name: "Close" }));
    await press(button("Cancel"));
    routes[`POST ${CHANGE}`] = answer;
    await press(button("Remove: openai in prod"));
    await press(dialog().getByRole("button", { name: "Remove" }));
    expect(dialog().getByRole("alert").textContent).toMatch(/^It is not clear whether the change was made/);
    expect(dialog().getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    expect(reads()).toBe(3);
  });

  it("says that what it shows may be old when the read after an unclear answer fails too", async () => {
    await show();
    routes["GET /api/environments"] = lost;
    routes[`POST ${CHANGE}`] = lost;
    await press(button("Remove: openai in prod"));
    await press(dialog().getByRole("button", { name: "Remove" }));
    expect(dialog().getByRole("alert").textContent).toMatch(/^It is not clear whether the change was made.*could not read the environments again/);
  });

  it("opens nothing for a challenge that comes after its form was closed", async () => {
    await show();
    await fillSecret();
    let give: (answer: unknown) => void = () => {};
    routes[`POST ${CHALLENGE}`] = () => new Promise((resolve) => (give = resolve));
    await next();
    await press(button("Cancel"));
    await act(async () => give({ options: {}, content: secretContent() }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("an environment that holds broker commands", () => {
  const NBSP = String.fromCharCode(0xa0);
  const FILLER = String.fromCharCode(0x3164);
  const place = { prefix: "id=", kind: "number" };
  const stale: CommandRow = { command: "report", program: "/opt/psql", args: [], variables: [{ variable: "A", secret: "mail" }, { variable: "B", secret: "warehouse" }, { variable: "C", secret: "warehouse" }], at: AT, why: "it is not signed" };
  const holding = (...commands: CommandRow[]): EnvironmentsView => ({ ...VIEW, environments: [{ name: "prod", secrets: [openai, maps], commands }, { name: "test", secrets: [], commands: [] }] });
  const WITH = holding(mailer, stale);
  type Fields = Omit<CommandRow, "at" | "counts" | "why">;
  const fieldsOf = ({ command, program, args, variables }: CommandRow): Fields => ({ command, program, args, variables });
  const commandContent = (over: Partial<Fields> & { environment?: string } = {}): SignedContent => ({ kind: "command", environment: "prod", ...fieldsOf(mailer), at: NEW, ...over });
  const EXACT = { selector: ".environments-exact" };

  /** The row of a command in prod. */
  const row = (name: string) => {
    const found = screen.getByRole("region", { name: "prod" }).querySelectorAll<HTMLElement>(".environments-row");
    const wanted = [...found].find((r) => r.querySelector("h4")?.textContent === name);
    if (wanted === undefined) throw new Error(`no row for ${name}`);
    return wanted;
  };
  const items = (root: Element | null | undefined) => [...(root?.querySelectorAll(".environments-args > li") ?? [])].map((li) => li.textContent?.trim());
  const marks = (root: Element) => [...root.querySelectorAll("mark")].map((m) => m.textContent);
  /** A field of the open dialog. */
  const fact = (label: string): Element => {
    const found = [...screen.getByRole("dialog").querySelectorAll(".k-fact")].find((f) => f.querySelector("dt")?.textContent === label)?.querySelector("dd");
    if (found == null) throw new Error(`no field ${label}`);
    return found;
  };
  const openAdd = () => press(button("Add a broker command to prod"));
  const openEdit = (name = "send-mail") => press(button(`Edit: ${name} in prod`));
  const fillCommand = async () => {
    await openAdd();
    type("Name", " mailer ");
    type("Program", " /opt/mailer ");
    type("Variable 1: secret", " mail ");
  };
  const sent = (n = 0) => (posts()[n]?.[1] as { change: Fields; version: string }).change;
  /** Asks for the challenge of the open form and gives the answer. */
  const answer = async (content: SignedContent, before?: CommandRow) => {
    answerWith(content, before === undefined ? {} : { before });
    await next();
  };
  const signed = async (content: SignedContent) => {
    const n = posts().length;
    routes[`POST ${SIGN}`] = WITH;
    await signIt();
    expect(posts()[n]).toEqual([SIGN, { content, assertion: { id: "fake-assertion" } }]);
  };

  it("shows each command with all its parts, and why one does not count, and no heading without any", async () => {
    await show(WITH);
    const prod = within(screen.getByRole("region", { name: "prod" }));
    expect(prod.getByRole("heading", { name: "Broker commands" })).toBeTruthy();
    expect(prod.getByText((_, element) => element?.tagName === "P" && element.textContent === "Programs Klyro runs outside the sandbox, with a secret in their environment. A worker runs one with klyro worker run.")).toBeTruthy();
    const mail = row("send-mail");
    expect(within(mail).getByText("/usr/local/bin/send-mail", EXACT)).toBeTruthy();
    expect(items(mail)).toEqual(["--to", "id= the worker gives a number of 1 to 18 digits"]);
    expect(mail.textContent).toContain("MAIL_API_KEY with the secret mail");
    expect(mail.textContent).toMatch(/Signed /);
    expect(mail.textContent).not.toMatch(/Does not count|No value is stored/);
    expect(within(mail).queryByRole("button", { name: /^Sign again/ })).toBeNull();
    const report = row("report");
    expect(report.textContent).toContain("Does not count it is not signed");
    expect(report.textContent).toContain("Argumentsnone");
    for (const name of ["Sign again", "Edit", "Remove"]) expect(within(report).getByRole("button", { name: `${name}: report in prod` })).toBeTruthy();
    const test = within(screen.getByRole("region", { name: "test" }));
    expect(test.queryByText("Broker commands")).toBeNull();
    expect(test.queryByText(/^Programs Klyro runs/)).toBeNull();
  });

  it("offers to store a secret once per command, also one with no entry, and not when the store cannot be listed", async () => {
    await show(WITH);
    expect(within(row("report")).getAllByRole("button", { name: /^Store a value/ }).map((b) => b.getAttribute("aria-label"))).toEqual(["Store a value: warehouse, for report in prod"]);
    await press(button("Store a value: warehouse, for report in prod"));
    expect(screen.getByRole("region", { name: "Store a value" }).textContent).toContain("The value of the secret warehouse.");
    cleanup();
    const { stored: _stored, ...unlisted } = WITH;
    await show(unlisted);
    expect(within(row("report")).queryByText(/No value is stored|klyro secret set/)).toBeNull();
  });

  it("shows arguments that differ as items that differ, in the list and in the dialog", async () => {
    const args = ["a b", "", "id=", place, { prefix: "", kind: "host" }];
    await show(holding({ ...mailer, args }));
    const shown = ["'a b'", "''", "id=", "id= the worker gives a number of 1 to 18 digits", "the worker gives host"];
    expect(items(row("send-mail"))).toEqual(shown);
    // The words of a place stand outside the code.
    expect([...row("send-mail").querySelectorAll(".environments-args code")].map((c) => c.textContent)).toEqual(["'a b'", "''", "id=", "id="]);
    await openEdit();
    type("Argument 2: text", "x");
    choose(screen.getByLabelText("Argument 5: kind"), "word");
    await answer(commandContent({ args }));
    expect(items(fact("Arguments"))).toEqual(shown);
  });

  it("shows characters nobody sees as marked escapes, and keeps every space", async () => {
    const args = ["a b", `a${NBSP}b`, `a${FILLER}b`, "\\u202e", RLO, "a  b"];
    const program = `/opt/my${NBSP}tool`;
    await show(holding({ ...mailer, program, args }));
    const mail = row("send-mail");
    expect(items(mail)).toEqual(["'a b'", "'a\\u00a0b'", "'a\\u3164b'", "'\\u202e'", "'\\u202e'", "'a  b'"]);
    expect([...mail.querySelectorAll(".environments-args > li")].map((li) => marks(li))).toEqual([[], ["\\u00a0"], ["\\u3164"], [], ["\\u202e"], []]);
    expect(within(mail).getByText((_t, e) => e?.className === "environments-exact" && e.textContent === "'/opt/my\\u00a0tool'")).toBeTruthy();
    expect(/\.environments-exact \{([^}]*)\}/.exec(css)?.[1]).toContain("white-space: pre-wrap;");
    await openEdit();
    const now = ["a b", `a${NBSP}b`, `a${FILLER}b`, RLO, "\\u202e", "a  b"];
    await answer(commandContent({ program: "/opt/my  tool", args: now }), { ...mailer, program, args });
    expect(fact("Program").textContent).toBe("'/opt/my  tool' was: '/opt/my\\u00a0tool'");
    expect(marks(fact("Program"))).toEqual(["\\u00a0"]);
    expect([...fact("Program").querySelectorAll("code")].every((c) => c.className === "environments-exact")).toBe(true);
    // The two lists read the same but for the marks, and still count as changed.
    expect(fact("Arguments").querySelectorAll("ol")).toHaveLength(2);
    expect(fact("Arguments").querySelector(".environments-was")?.textContent).toMatch(/^was:/);
    expect([...fact("Arguments").querySelectorAll("ol")].map((ol) => [...ol.querySelectorAll("li")].map((li) => marks(li).length))).toEqual([[0, 1, 1, 1, 0, 0], [0, 1, 1, 0, 1, 0]]);
  });

  it("adds one: exactly what was typed, then every field as the server has it, and that content", async () => {
    await show(WITH);
    await fillCommand();
    await press(button("Add an argument"));
    type("Argument 1: text", " a b ");
    await press(button("Add an argument"));
    choose(screen.getByLabelText("Argument 2: kind"), "uuid");
    await press(button("Add a variable"));
    type("Variable 2: secret", "openai");
    type("Variable 2: name", " ALSO ");
    const content = commandContent({ command: "mailer", program: "/opt/other", args: ["other"], variables: [{ variable: "ALSO", secret: "openai" }, { variable: "MAIL_API_KEY", secret: "mail" }] });
    await answer(content);
    expect(posts()).toEqual([
      [CHALLENGE, { change: { kind: "command", environment: "prod", command: "mailer", program: "/opt/mailer", args: [" a b ", { prefix: "", kind: "uuid" }], variables: [{ variable: "MAIL_API_KEY", secret: "mail" }, { variable: "ALSO", secret: "openai" }] }, version: "v1" }],
    ]);
    expect(title()).toBe("Add the broker command mailer to prod");
    expect(Object.entries(facts()).map(([label, text]) => [label, String(text).trim()])).toEqual([
      ["Environment", "prod"],
      ["Broker command", "mailer"],
      ["Program", "/opt/other"],
      ["Arguments", "other"],
      ["Variables", "ALSO with the secret openai MAIL_API_KEY with the secret mail"],
      ["Time", NEW],
    ]);
    expect(passkey.get).not.toHaveBeenCalled();
    await signed(content);
    expect(passkey.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("edits one: every field is filled in, and the dialog shows what stood before", async () => {
    const before: CommandRow = { ...mailer, args: ["--to", place, "--now"], variables: [{ variable: "HOST_KEY", secret: "host" }, { variable: "MAIL_API_KEY", secret: "mail" }] };
    await show(holding(before));
    await openEdit();
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect([value("Program"), value("Argument 1: text"), value("Argument 2: text before it"), value("Argument 3: text")]).toEqual([before.program, "--to", "id=", "--now"]);
    expect(chosen(screen.getByLabelText("Argument 2: kind"))).toBe("number");
    expect([1, 2].map((n) => [value(`Variable ${n}: secret`), value(`Variable ${n}: name`)])).toEqual([["host", "HOST_KEY"], ["mail", "MAIL_API_KEY"]]);
    type("Program", "/opt/new");
    await press(button("Move up: argument 3"));
    type("Variable 2: secret", "openai");
    const change = { program: "/opt/new", args: ["--to", "--now", place], variables: [{ variable: "HOST_KEY", secret: "host" }, { variable: "MAIL_API_KEY", secret: "openai" }] };
    const content = commandContent(change);
    await answer(content, before);
    expect(sent()).toEqual({ kind: "command", environment: "prod", command: "send-mail", ...change });
    expect(title()).toBe("Change the broker command send-mail in prod");
    expect(facts().Program).toBe(`/opt/new was: ${before.program}`);
    const [now, was] = fact("Arguments").querySelectorAll("ol");
    const number = "id= the worker gives a number of 1 to 18 digits";
    expect([now, was].map((ol) => [...(ol?.children ?? [])].map((li) => li.textContent?.trim()))).toEqual([["--to", "--now", number], ["--to", number, "--now"]]);
    expect([...fact("Variables").querySelectorAll("li")].map((li) => li.textContent?.trim())).toEqual(["HOST_KEY with the secret host", "MAIL_API_KEY with the secret openai added", "MAIL_API_KEY with the secret mail removed"]);
    expect(facts().Time).toBe(`${NEW} was: ${AT}`);
    await signed(content);
  });

  it("keeps a place of a kind it does not know, and asks for a kind", async () => {
    await show(holding({ ...mailer, args: [{ prefix: "h=", kind: "host" }] }));
    await openEdit();
    expect([chosen(screen.getByLabelText("Argument 1: kind")), value("Argument 1: text before it")]).toEqual(["", "h="]);
    expect(optionsOf(screen.getByLabelText("Argument 1: kind")).map((o) => o.value)).toEqual(["", "fixed", "number", "word", "date", "uuid"]);
    expect(button("Next").disabled).toBe(true);
    choose(screen.getByLabelText("Argument 1: kind"), "date");
    expect(button("Next").disabled).toBe(false);
    await answer(commandContent());
    expect(sent().args).toEqual([{ prefix: "h=", kind: "date" }]);
  });

  it("signs one again as it is stored, an empty argument too", async () => {
    const old: CommandRow = { ...stale, args: ["", " x "] };
    await show(holding(old));
    const content = commandContent(fieldsOf(old));
    answerWith(content, { before: old });
    await press(button("Sign again: report in prod"));
    expect(posts()).toEqual([[CHALLENGE, { change: { kind: "command", environment: "prod", ...fieldsOf(old) }, version: "v1" }]]);
    expect(title()).toBe("Sign again: the broker command report in prod");
    expect(dialog().getByText("What stands now does not count: it is not signed.")).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).not.toMatch(/added|removed/);
    expect(dialog().getAllByText(/was:/)).toHaveLength(1);
    await signed(content);
  });

  it("says in each signing dialog that the program runs outside the sandbox, and of places only with one", async () => {
    await show(WITH);
    const outside = /^Klyro runs this program outside the sandbox, with the secrets below in its environment, whenever a worker with this environment asks\. .*Klyro refuses to run it while the program, or a file that an argument names by its full path, is where a worker can write\. A program that it starts by its bare name is searched only in \/usr\/bin, \/bin, \/usr\/sbin, \/sbin, \/opt\/homebrew\/bin and \/usr\/local\/bin, in this order, without those that are missing or that a worker can write\. Sign only for a program you know\.$/;
    const places = /^The worker chooses what goes into each place\. .*a number can be read as an address/;
    const says = async (place: boolean) => {
      expect(dialog().getByText(outside)).toBeTruthy();
      expect(dialog().queryByText(places) !== null).toBe(place);
      await press(dialog().getByRole("button", { name: "Cancel" }));
    };
    await fillCommand();
    await answer(commandContent({ command: "mailer", args: ["x"] }));
    await says(false);
    await press(button("Cancel"));
    await openEdit();
    await answer(commandContent(), mailer);
    await says(true);
    await press(button("Cancel"));
    answerWith(commandContent(fieldsOf(stale)), { before: stale });
    await press(button("Sign again: report in prod"));
    await says(false);
    // A secret's dialog has neither.
    await fillSecret();
    await answer(secretContent());
    expect(dialog().queryByText(outside)).toBeNull();
  });

  it("opens a long signing dialog at its top, though the focus is on a button at its end", async () => {
    await show(WITH);
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
      // What a browser does for a focused button that is out of sight.
      const around = this.closest("dialog");
      if (around !== null) around.scrollTop = 500;
      focus.call(this);
    });
    answerWith(commandContent(fieldsOf(stale)), { before: stale });
    await press(button("Sign again: report in prod"));
    expect(document.activeElement).toBe(dialog().getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("dialog").scrollTop).toBe(0);
    spy.mockRestore();
  });

  it("orders the arguments, and moves the focus with each step", async () => {
    await show(WITH);
    await fillCommand();
    const focused = () => document.activeElement;
    for (const [i, text] of ["one", "two", "three"].entries()) {
      await press(button("Add an argument"));
      expect(focused()).toBe(screen.getByLabelText(`Argument ${i + 1}: kind`));
      type(`Argument ${i + 1}: text`, text);
    }
    expect(screen.queryByRole("button", { name: "Move up: argument 1" })).toBeNull();
    await press(button("Move up: argument 3"));
    expect(focused()).toBe(button("Move up: argument 2"));
    await press(button("Move up: argument 2"));
    expect(value("Argument 1: text")).toBe("three");
    expect(focused()).toBe(screen.getByLabelText("Argument 1: kind"));
    await press(button("Remove argument 2"));
    expect(focused()).toBe(button("Add an argument"));
    await press(button("Add a variable"));
    expect(focused()).toBe(screen.getByLabelText("Variable 2: secret"));
    await press(button("Remove variable 2"));
    expect(focused()).toBe(button("Add a variable"));
    expect(screen.queryByRole("button", { name: "Remove variable 1" })).toBeNull();
    await answer(commandContent({ command: "mailer" }));
    expect(sent().args).toEqual(["three", "two"]);
  });

  it("is filled and sent with the keyboard alone", async () => {
    await show(WITH);
    await fillCommand();
    await press(button("Add an argument"));
    const kind = screen.getByLabelText("Argument 1: kind");
    expect(document.activeElement).toBe(kind);
    for (const key of ["ArrowDown", "ArrowDown", "Enter"]) act(() => void fireEvent.keyDown(kind, { key }));
    expect(chosen(kind)).toBe("number");
    const form = screen.getByRole<HTMLFormElement>("form");
    // Every control is reached with Tab and is a real button or field, so Enter and Space press it.
    for (const control of form.querySelectorAll<HTMLElement>("input, button")) expect(control.tabIndex, control.outerHTML).toBe(0);
    expect(button("Next").type).toBe("submit");
    expect([...form.querySelectorAll("button")].filter((b) => b.type === "submit")).toHaveLength(1);
    answerWith(commandContent({ command: "mailer" }));
    // What Enter in a text field does.
    await act(async () => form.requestSubmit());
    expect(sent().args).toEqual([{ prefix: "", kind: "number" }]);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("follows each secret's name with its own variable until it is edited", async () => {
    await show(WITH);
    await fillCommand();
    await press(button("Add a variable"));
    type("Variable 2: secret", "a-token");
    expect([value("Variable 1: name"), value("Variable 2: name")]).toEqual(["MAIL_API_KEY", "A_TOKEN"]);
    type("Variable 1: name", "MINE");
    type("Variable 1: secret", "other");
    type("Variable 2: secret", "b-token");
    expect([value("Variable 1: name"), value("Variable 2: name")]).toEqual(["MINE", "B_TOKEN"]);
  });

  it("leaves Next off while a field is empty, and on with no arguments or an empty text before a place", async () => {
    await show(WITH);
    await fillCommand();
    const on = () => !button("Next").disabled;
    expect(on()).toBe(true);
    for (const [label, text] of [["Name", "mailer"], ["Program", "/opt/mailer"], ["Variable 1: secret", "mail"], ["Variable 1: name", "MAIL"]] as const) {
      type(label, " ");
      expect(on(), label).toBe(false);
      type(label, text);
      expect(on(), label).toBe(true);
    }
    await press(button("Add an argument"));
    expect(on()).toBe(false);
    type("Argument 1: text", " ");
    expect(on()).toBe(true);
    type("Argument 1: text", "");
    choose(screen.getByLabelText("Argument 1: kind"), "word");
    expect(on()).toBe(true);
    await press(button("Add a variable"));
    expect(on()).toBe(false);
  });

  it("keeps what was typed after a 400, beside the server's words", async () => {
    await show(WITH);
    await fillCommand();
    await press(button("Add an argument"));
    type("Argument 1: text", " -c ");
    routes[`POST ${CHALLENGE}`] = fail(400, "that program is a shell");
    await next();
    expect(within(screen.getByRole("form")).getByRole("alert").textContent).toBe("that program is a shell");
    expect(["Name", "Program", "Argument 1: text", "Variable 1: secret", "Variable 1: name"].map(value)).toEqual([" mailer ", " /opt/mailer ", " -c ", " mail ", "MAIL_API_KEY"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("looks again after a 409 and a 403 with the new version, signs nothing by itself, and says what changed", async () => {
    await show(WITH);
    await openEdit();
    type("Program", "/opt/new");
    routes[`POST ${CHALLENGE}`] = fail(409, "the environments changed");
    await next();
    routes["GET /api/environments"] = { ...WITH, version: "v2" };
    const content = commandContent({ program: "/opt/new" });
    answerWith(content);
    await press(button("Look again"));
    expect(posts()[1]?.[1]).toMatchObject({ version: "v2", change: { program: "/opt/new" } });
    expect(dialog().getByText("This was removed since you opened the form. Signing adds it again.")).toBeTruthy();
    expect(passkey.get).not.toHaveBeenCalled();
    routes[`POST ${SIGN}`] = fail(403, "the challenge was used");
    await signIt();
    routes["GET /api/environments"] = { ...WITH, version: "v3" };
    answerWith(content, { before: { ...mailer, args: [...mailer.args].reverse() } });
    await press(dialog().getByRole("button", { name: "Look again" }));
    expect(posts()[3]?.[1]).toMatchObject({ version: "v3" });
    expect(dialog().getByText(/^This was changed since you opened the form/)).toBeTruthy();
    expect(passkey.get).toHaveBeenCalledTimes(1);
  });

  it.each<[string, SignedContent]>([
    ["a secret", secretContent()],
    ["a command of another name", commandContent({ command: "other" })],
    ["a command of another environment", commandContent({ command: "mailer", environment: "test" })],
  ])("opens no dialog for an answer about %s to a question about a command", async (_what, content) => {
    await show(WITH);
    await fillCommand();
    await answer(content);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(/the answer was not Klyro's/)).toBeTruthy();
  });

  it("opens no dialog for an answer about a command to a question about a secret", async () => {
    await show(WITH);
    await fillSecret();
    await answer(commandContent());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(/the answer was not Klyro's/)).toBeTruthy();
  });

  it("removes one without a signature, and shows the command that does the same", async () => {
    await show(WITH);
    await press(button("Remove: send-mail in prod"));
    expect(dialog().getByText("Workers that get prod can no longer run send-mail. The values of its secrets stay in the secret store. To add it again, you sign it again.")).toBeTruthy();
    expect(dialog().getByText("klyro env rm prod --command send-mail")).toBeTruthy();
    expect(posts()).toEqual([]);
    routes[`POST ${CHANGE}`] = holding(stale);
    await press(dialog().getByRole("button", { name: "Remove" }));
    expect(posts()).toEqual([[CHANGE, { change: { kind: "remove-command", environment: "prod", command: "send-mail" } }]]);
    expect(passkey.get).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "send-mail" })).toBeNull());
  });

  it("names the commands that use a secret when it is removed, and none for one that none uses", async () => {
    const uses = [{ variable: "K", secret: "openai" }];
    await show(holding({ ...mailer, variables: uses }, { ...stale, variables: uses }));
    await press(button("Remove: maps in prod"));
    expect(screen.getByRole("dialog").textContent).not.toContain("These broker commands");
    await press(dialog().getByRole("button", { name: "Cancel" }));
    await press(button("Remove: openai in prod"));
    expect(dialog().getByText("These broker commands of prod use it and keep it until you remove them too: send-mail, report")).toBeTruthy();
    routes[`POST ${CHANGE}`] = WITH;
    await press(dialog().getByRole("button", { name: "Remove" }));
    expect(posts()).toEqual([[CHANGE, { change: { kind: "remove-secret", environment: "prod", secret: "openai" } }]]);
  });

  it("says that removing an environment takes its commands too", async () => {
    await show(WITH);
    await press(button("Remove: prod"));
    expect(dialog().getByText(/its broker commands are removed too/)).toBeTruthy();
  });

  it.each(["missing", "unreadable"] as const)("signs none with a passkey that is %s, and still removes", async (state) => {
    await show({ ...WITH, passkey: state });
    for (const name of ["Add a broker command to prod", "Edit: send-mail in prod", "Sign again: report in prod"]) expect(button(name).disabled, name).toBe(true);
    expect(button("Remove: send-mail in prod").disabled).toBe(false);
  });

  it("shows HTML and hidden characters as text in every part, and posts them as they came", async () => {
    const odd = (what: string) => `${what}${RLO}${XSS}`;
    const nasty: CommandRow = { command: odd("name"), program: odd("/program"), args: [odd("text"), { prefix: odd("prefix"), kind: "word" }], variables: [{ variable: odd("VARIABLE"), secret: odd("secret") }], at: AT, why: odd("reason") };
    await show(holding(nasty));
    const parts = ["name", "/program", "text", "prefix", "VARIABLE", "secret", "reason"].map((what) => `${what}\\u202e${XSS}`);
    const main = document.querySelector("main");
    for (const part of parts) expect(main?.textContent).toContain(part);
    const content = commandContent(fieldsOf(nasty));
    answerWith(content, { before: nasty });
    await press(button(`Sign again: name\\u202e${XSS} in prod`));
    for (const part of parts) expect(screen.getByRole("dialog").textContent).toContain(part);
    expect(document.querySelector("main img, dialog img")).toBeNull();
    expect(document.querySelector("main")?.textContent).not.toContain(RLO);
    await signed(content);
  });

  it("has no field for a value, and says where a key goes", async () => {
    await show(WITH);
    await openAdd();
    const form = screen.getByRole("form", { name: "Add a broker command to prod" });
    expect(form.textContent).toContain("Never put the key itself here, nor in an argument. Store it with klyro secret set <name> in a terminal.");
    expect(form.textContent).toContain("Stored: openai, mail");
    await press(button("Add an argument"));
    expect(within(form).getAllByRole("textbox").map((f) => document.querySelector(`label[for="${f.id}"]`)?.textContent)).toEqual(["Name", "Program", "Argument 1: text", "Variable 1: secret", "Variable 1: name"]);
  });
});

describe("a change that needs no signature", () => {
  it.each([
    ["Remove: openai in prod", "Remove", { kind: "remove-secret", environment: "prod", secret: "openai" }, "klyro env rm prod openai"],
    ["Remove: prod", "Remove", { kind: "remove-environment", environment: "prod" }, "klyro env rm prod"],
    [`No environment: ${TRACK}`, "No environment", { kind: "bind-none", track: TRACK }, "klyro env bind acme/app#1 --none"],
    ["Remove: the binding of acme/app", "Remove", { kind: "unbind", target: "repo", name: "acme/app" }, "klyro env unbind acme/app"],
  ])("%s asks once, shows the command and sends one request", async (name, run, change, command) => {
    await show();
    await press(button(name));
    expect(dialog().getByText(command)).toBeTruthy();
    expect(posts()).toEqual([]);
    routes[`POST ${CHANGE}`] = { ...VIEW, environments: [] };
    await press(dialog().getByRole("button", { name: run }));
    expect(posts()).toEqual([[CHANGE, { change }]]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("No environments yet")).toBeTruthy();
    expect(passkey.get).not.toHaveBeenCalled();
  });

  it("makes a new environment by its name", async () => {
    await show();
    await press(button("New environment"));
    expect(dialog().getByText(/gives nobody anything yet/)).toBeTruthy();
    fireEvent.change(dialog().getByLabelText("Name"), { target: { value: "staging" } });
    expect(dialog().getByText("klyro env create staging")).toBeTruthy();
    routes[`POST ${CHANGE}`] = VIEW;
    await press(dialog().getByRole("button", { name: "Create" }));
    expect(posts()).toEqual([[CHANGE, { change: { kind: "create", environment: "staging" } }]]);
  });

  it("gives a track with no binding none on purpose from the form", async () => {
    await show(NO_REPO);
    await press(button("Bind an environment"));
    choose(screen.getByLabelText("Track"), OTHER);
    choose(screen.getByLabelText("Environment"), "-");
    await next();
    routes[`POST ${CHANGE}`] = VIEW;
    await press(dialog().getByRole("button", { name: "No environment" }));
    expect(posts()).toEqual([[CHANGE, { change: { kind: "bind-none", track: OTHER } }]]);
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("shows a 409 in the dialog and reads again, so that Remove then asks for the signature", async () => {
    await show(NO_REPO);
    await press(button(`Remove: the binding of ${TRACK}`));
    routes[`POST ${CHANGE}`] = fail(409, "a repo has an environment");
    routes["GET /api/environments"] = VIEW;
    await press(dialog().getByRole("button", { name: "Remove" }));
    expect(dialog().getByRole("alert").textContent).toBe("a repo has an environment");
    expect(reads()).toBe(2);
    await press(dialog().getByRole("button", { name: "Cancel" }));
    answerWith({ kind: "unbind", target: "track", name: TRACK, environment: "prod", at: NEW });
    await press(button(`Remove: the binding of ${TRACK}`));
    expect(posts()[1]?.[0]).toBe(CHALLENGE);
  });
});

describe("text and focus", () => {
  /** Presses a button that asks for a challenge, and drops the focus before the answer, as a browser does when a focused button turns off. happy-dom keeps it. */
  async function loseFocusWhileAsked(target: HTMLElement, content: SignedContent): Promise<void> {
    let give: (answer: unknown) => void = () => {};
    routes[`POST ${CHALLENGE}`] = () => new Promise((resolve) => (give = resolve));
    target.focus();
    await press(target);
    // happy-dom does not blur a disabled button, so the focus goes to another one, which is then removed.
    const other = document.body.appendChild(document.createElement("button"));
    act(() => other.focus());
    act(() => other.remove());
    expect(document.activeElement).toBe(document.body);
    await act(async () => give({ options: {}, content }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  }

  it("shows HTML and hidden characters as text, and posts them as they came", async () => {
    const hosts = [`a${RLO}.example`, `b${ZWSP}.example`, XSS];
    await show({ ...VIEW, environments: [{ name: "prod", secrets: [{ ...maps, hosts, why: XSS }], commands: [] }] });
    const content = secretContent({ secret: "maps", hosts });
    answerWith(content);
    for (const text of ["a\\u202e.example", "b\\u200b.example", XSS]) expect(document.querySelector("main")?.textContent).toContain(text);
    await press(button("Edit: maps in prod"));
    const form = screen.getByRole("form");
    for (const text of ["a\\u202e.example", "b\\u200b.example", XSS]) expect(form.textContent).toContain(text);
    await press(button("Cancel"));
    await press(button("Sign again: maps in prod"));
    for (const text of ["a\\u202e.example", "b\\u200b.example", XSS]) expect(facts().Hosts).toContain(text);
    expect(document.querySelector("main img")).toBeNull();
    expect(document.querySelector("dialog img")).toBeNull();
    routes[`POST ${SIGN}`] = VIEW;
    await signIt();
    expect(posts()[1]?.[1]).toMatchObject({ content: { hosts } });
  });

  it("moves the focus back to Next when the dialog its form opened is cancelled", async () => {
    await show();
    // An earlier action's button must not get the focus instead.
    await press(button("Remove: openai in prod"));
    await press(dialog().getByRole("button", { name: "Cancel" }));
    await fillSecret();
    await loseFocusWhileAsked(button("Next"), secretContent());
    await press(dialog().getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(button("Next")));
  });

  it("moves the focus back to the row's button when its dialog is cancelled while a form is open", async () => {
    await show();
    await fillSecret();
    const again = button("Sign again: maps in prod");
    await loseFocusWhileAsked(again, secretContent({ ...maps }));
    await press(dialog().getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(again));
  });

  it("moves the focus into the form and the dialog, and back to the button that opened it", async () => {
    await show();
    const add = button("Add a secret to prod");
    add.focus();
    await press(add);
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
    await press(button("Cancel"));
    expect(document.activeElement).toBe(add);
    const remove = button("Remove: openai in prod");
    remove.focus();
    await press(remove);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(remove));
    await press(remove);
    routes[`POST ${CHANGE}`] = { ...VIEW, environments: [{ name: "prod", secrets: [maps], commands: [] }] };
    await press(dialog().getByRole("button", { name: "Remove" }));
    expect(screen.queryByRole("button", { name: "Remove: openai in prod" })).toBeNull();
  });
});

describe("a secret's value", () => {
  const MARK = "marker-value-0042!";
  /** Its SHA-256. */
  const DIGEST = "5bcff469bc7c2949847be971674546a708dba0a39b93701b6fa51aadc65b0515";
  const VALUE = "/api/environments/value";
  const CONTENT = (name: string, replace: boolean) => ["/api/admin/sign", { action: { kind: "admin", action: { id: "secret-value-set", name, digest: DIGEST, replace } } }];
  const SENT = (name: string, replace: boolean) => [VALUE, { secret: name, value: MARK, replace, assertion: { id: "fake-assertion" } }];
  const UNCLEAR = /It is not clear whether the value was stored/;
  const form = () => screen.getByRole("region", { name: /^(Store|Replace) a value$/ });
  const field = () => screen.getByLabelText<HTMLInputElement>("Value");
  const openTyped = async (name: string) => {
    await press(button("Store a value"));
    type("Name", name);
  };
  /** Presses the form's button, and waits for what comes of it: the digest is worked out outside React. */
  const submit = async (label = "Sign and store") => {
    await press(button(label));
    await waitFor(() => expect(screen.queryByRole("region", { name: /^(Store|Replace) a value$/ })?.querySelector("[aria-busy]") ?? null).toBeNull());
  };
  let kept: Map<string, string>;
  beforeEach(() => {
    kept = stubStorage();
    routes["POST /api/admin/sign"] = { challenge: "v1" };
    routes[`POST ${VALUE}`] = { ...VIEW, stored: [...(VIEW.stored ?? []), "maps"] };
  });
  // The value is never in what the page shows, its address or what the browser keeps.
  afterEach(() => {
    expect([document.body.textContent, location.href, ...kept.values(), JSON.stringify({ ...sessionStorage })].join("\n")).not.toContain(MARK);
  });

  it("stores one for an entry without one: the digest is signed, the value is sent, and the answer shows", async () => {
    await show();
    await press(button("Store a value: maps in prod"));
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(document.activeElement).toBe(field());
    expect([field().type, field().autocomplete, field().closest("form")]).toEqual(["password", "new-password", null]);
    type("Value", MARK);
    await submit();
    expect(posts()).toEqual([CONTENT("maps", false), SENT("maps", false)]);
    expect(passkey.get).toHaveBeenCalledTimes(1);
    expect(await main().findByText("The value is stored.")).toBeTruthy();
    expect(screen.queryByLabelText("Value")).toBeNull();
    expect(button("Replace the value: maps in prod")).toBeTruthy();
  });

  it("stores one for a name without an entry, also with no environment yet", async () => {
    await show({ ...VIEW, environments: [], bindings: [] });
    await openTyped("fresh");
    type("Value", MARK);
    await submit();
    expect(posts()).toEqual([CONTENT("fresh", false), SENT("fresh", false)]);
  });

  it.each([
    ["a refusal", () => fail(403, "no")],
    ["a 500", () => fail(500, "no")],
    ["no answer", () => () => new Promise(() => {})],
  ])("empties the field once the value is sent, with %s", async (_, answer) => {
    routes[`POST ${VALUE}`] = answer();
    await show();
    await press(button("Store a value: maps in prod"));
    type("Value", MARK);
    await press(button("Sign and store"));
    await waitFor(() => expect(posts()).toHaveLength(2));
    await waitFor(() => expect(field().value).toBe(""));
  });

  it("names every environment that uses the secret before a replacement is signed, by a command too", async () => {
    const command = { ...mailer, why: "it is not signed", variables: [{ variable: "OPENAI", secret: "openai" }] };
    await show({ ...VIEW, environments: [VIEW.environments[0], { name: "test", secrets: [], commands: [command] }, { name: "spare", secrets: [], commands: [] }] });
    await press(button("Replace the value: openai in prod"));
    expect(form().textContent).toContain("The value of today is lost, and Klyro cannot give it back. These environments use this secret: prod, test.");
    expect(posts()).toEqual([]);
    type("Value", MARK);
    await submit("Sign and replace");
    expect(posts()).toEqual([CONTENT("openai", true), SENT("openai", true)]);
    expect(await main().findByText("The value is replaced.")).toBeTruthy();
  });

  it("turns into a replacement for a typed name that has a value", async () => {
    await show();
    await openTyped("mai");
    expect(form().textContent).not.toContain("lost");
    type("Name", "mail");
    expect(form().textContent).toContain("The value of today is lost, and Klyro cannot give it back. No environment uses this secret.");
    expect(posts()).toEqual([]);
    type("Value", MARK);
    await submit("Sign and replace");
    expect(posts()).toEqual([CONTENT("mail", true), SENT("mail", true)]);
  });

  it.each([
    ["a name with a capital", "Wrong-Name", MARK, /a secret's name is 1 to 63 lowercase letters/],
    ["a name of Klyro's own", "klyro-push-zz", MARK, /one of Klyro's own/],
    ["a short value", "fresh", "short-zz", /a secret's value is one line of 12 to 8192/],
    ["a value with a space at its end", "fresh", "ends-with-a-space ", /a secret's value is one line of 12 to 8192/],
  ])("sends nothing for %s, and shows the rule without what was typed", async (_, name, typed, rule) => {
    await show();
    await openTyped(name);
    type("Value", typed);
    await submit();
    expect(within(form()).getByText(rule)).toBeTruthy();
    for (const text of [name, typed.trim()]) expect(form().textContent).not.toContain(text);
    expect(posts()).toEqual([]);
  });

  it("does not follow the page's own poll, and after a 409 goes on from a new read with the other replace", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await show();
    await press(button("Store a value: maps in prod"));
    type("Value", MARK);
    routes["GET /api/environments"] = { ...VIEW, stored: ["maps"] };
    // The page puts a read off while the owner is in a field.
    act(() => button("Cancel").focus());
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(reads()).toBe(2);
    routes[`POST ${VALUE}`] = fail(409, "a value is stored under maps already");
    await submit();
    expect(posts()[1]).toEqual(SENT("maps", false));
    expect(reads()).toBe(3);
    expect(form().textContent).toContain("Nothing was stored: a value is stored under maps already");
    expect(form().textContent).toContain("These environments use this secret: prod.");
    expect(form().textContent).not.toMatch(UNCLEAR);
    expect(field().value).toBe("");
    type("Value", MARK);
    await submit("Sign and replace");
    expect(posts().slice(2)).toEqual([CONTENT("maps", true), SENT("maps", true)]);
  });

  it.each([
    ["a 500", () => fail(500, "broken"), true],
    ["a lost connection", () => lost, true],
    ["a 400", () => fail(400, "broken"), false],
    ["a 403", () => fail(403, "broken"), false],
  ])("says whether it is clear that nothing was stored after %s", async (_, answer, unclear) => {
    routes[`POST ${VALUE}`] = answer();
    await show();
    await press(button("Store a value: maps in prod"));
    type("Value", MARK);
    await submit();
    expect(within(form()).getByRole("alert").textContent).toMatch(unclear ? UNCLEAR : /^Nothing was stored: broken$/);
  });

  it("keeps the field after a cancelled prompt or a refused challenge, and drops it when the form closes", async () => {
    await show();
    await press(button("Store a value: maps in prod"));
    type("Value", MARK);
    passkey.get.mockRejectedValueOnce(dismissed());
    await submit();
    expect(within(form()).getByRole("alert").textContent).toBe("The passkey prompt was closed or timed out. Nothing was stored.");
    routes["POST /api/admin/sign"] = fail(403, "no challenge");
    await submit();
    expect(within(form()).getByRole("alert").textContent).toBe("Nothing was stored: no challenge");
    expect(field().value).toBe(MARK);
    expect(posts().filter(([path]) => path === VALUE)).toEqual([]);
    await press(button("Cancel"));
    expect(document.activeElement).toBe(button("Store a value: maps in prod"));
    await press(button("Store a value: maps in prod"));
    expect(field().value).toBe("");
  });

  it("sends nothing when the form was closed while the prompt was open", async () => {
    let answer = (_: unknown) => {};
    passkey.get.mockReturnValueOnce(new Promise((resolve) => void (answer = resolve)));
    await show();
    await press(button("Store a value: maps in prod"));
    type("Value", MARK);
    await press(button("Sign and store"));
    await waitFor(() => expect(passkey.get).toHaveBeenCalled());
    await press(button("Cancel"));
    await act(async () => answer({ toJSON: () => ({ id: "fake-assertion" }) }));
    expect(posts().filter(([path]) => path === VALUE)).toEqual([]);
  });

  it("names the command in the form of a secret while the page can store no value", async () => {
    const { stored: _stored, ...unlisted } = VIEW;
    await show(unlisted);
    await press(button("Add a secret to prod"));
    expect(screen.getByRole("form", { name: "Add a secret to prod" }).textContent).toContain("this form does not ask for it. Store it with klyro secret set <name> in a terminal.");
  });

  it("has no button for a name of Klyro's own", async () => {
    await show({ ...VIEW, environments: [{ name: "prod", secrets: [{ ...openai, secret: "klyro-push-google" }, { ...openai, secret: "klyro-push-zz" }], commands: [] }], stored: ["klyro-push-google"] });
    expect(screen.queryByRole("button", { name: /value: klyro-push-/ })).toBeNull();
  });

  it.each(["no passkey", "no crypto.subtle", "a store that cannot be listed"])("turns the buttons off with %s, and shows the command", async (why) => {
    const { stored: _stored, ...unlisted } = VIEW;
    if (why === "no crypto.subtle") vi.stubGlobal("crypto", {});
    await show(why === "no passkey" ? { ...VIEW, passkey: "missing" } : why === "no crypto.subtle" ? VIEW : unlisted);
    const buttons = screen.getAllByRole<HTMLButtonElement>("button", { name: /^(Store a|Replace the) value/ });
    expect(buttons).toHaveLength(why === "a store that cannot be listed" ? 1 : 3);
    expect(buttons.every((b) => b.disabled)).toBe(true);
    expect(main().getByText("klyro secret set <name>")).toBeTruthy();
    if (buttons.length === 3) expect(main().getByText("klyro secret set maps")).toBeTruthy();
  });
});

describe("over Tailscale", () => {
  it.each([false, true])("has no link and no view, and asks for nothing, with remote.full %s", async (full) => {
    expect([viewFor("/environments"), viewFor("/environments", true, full)]).toEqual(["/environments", "/inbox"]);
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full };
    for (const path of ["/environments", "/more"]) {
      at(path);
      render(<App remote />);
      expect(await screen.findByRole("heading", { level: 1, name: path === "/more" ? "More" : /Inbox|Nothing needs you/ })).toBeTruthy();
      expect(document.querySelector('a[href="/environments"]')).toBeNull();
      cleanup();
    }
    expect(calls.filter((c) => c.path.startsWith("/api/environments"))).toEqual([]);
  });
});
