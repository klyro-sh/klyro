// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRow, EntryRow, EnvironmentsView, SignedContent } from "../../src/web/shared-environments";
import { App, viewFor } from "./App";
import { type Call, fail, at, stubFetch } from "./test-fetch";
import { dismissed, removePasskey, stubPasskey } from "./test-passkey";
import { choose, optionsOf } from "./test-select";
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
    expect(second).toContain("No value is stored under this name. Store it in a terminal: klyro secret set maps");
    expect(prod.getByText("Portal").title).toBe(TRACK);
    expect(within(screen.getByRole("region", { name: "test" })).getByText("acme/app")).toBeTruthy();
    const rows = within(screen.getByRole("region", { name: "Bindings" })).getAllByRole("listitem").map((li) => li.querySelector(".environments-body")?.textContent);
    expect(rows).toEqual(["Portal trackprod", `${OTHER} tracknone on purpose`, "acme/app repotestDoes not count it is not signed"]);
    expect(main().getByText(/No worker gets a secret yet/)).toBeTruthy();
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
    expect(form.textContent).toContain("Never put the key itself here. Store it with klyro secret set <name> in a terminal.");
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
  const WITH: EnvironmentsView = { ...VIEW, environments: [{ name: "prod", secrets: [openai], commands: [mailer] }, { name: "tools", secrets: [], commands: [{ ...mailer, why: XSS }] }] };

  it("shows its secrets as before, and nothing of a command", async () => {
    await show(WITH);
    expect(within(screen.getByRole("region", { name: "prod" })).getByRole("heading", { name: "openai" })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "tools" })).getByText("No secrets yet.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("send-mail");
  });

  it("still signs a secret into it, and says that removing it takes the commands too", async () => {
    await show(WITH);
    await fillSecret();
    answerWith(secretContent());
    await next();
    routes[`POST ${SIGN}`] = { ...WITH, version: "v2" };
    await signIt();
    expect(posts()[1]).toEqual([SIGN, { content: secretContent(), assertion: { id: "fake-assertion" } }]);
    await press(button("Remove: tools"));
    expect(dialog().getByText(/its broker commands are removed too/)).toBeTruthy();
  });

  it("asks for no signature when the answer is about something else than what was asked", async () => {
    await show(WITH);
    await fillSecret();
    const { counts: _, ...fields } = mailer;
    answerWith({ kind: "command", environment: "prod", ...fields });
    await next();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(/the answer was not Klyro's/)).toBeTruthy();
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
