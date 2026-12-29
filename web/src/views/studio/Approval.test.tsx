// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/inbox"}
// The page where the owner reads one revision of a draft, and signs exactly that one or sends it back.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openapi from "../../../../api/openapi.json";
import type { DraftAnswer, DraftChecksAnswer, DraftContentView } from "../../../../src/web/shared";
import { App } from "../../App";
import { isDraft } from "../../draft-api";
import { changed } from "../../live";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { dismissed, flush, removePasskey, stubPasskey, stubStorage } from "../../test-passkey";
import { fill } from "../../test-select";

const ID = "dr-0a1b2c3d";
const API = `/api/drafts/${ID}`;
const PAGE = `/studio?draft=${ID}&step=approve`;
const AT = "2026-12-28T10:00:00.000Z";
const hashOf = (n: number) => String(n).repeat(64).slice(0, 64);

const EMPTY: DraftContentView = {
  title: "Quiet hours",
  objective: "",
  background: "",
  approach: "",
  requirements: [],
  nonGoals: [],
  assumptions: [],
  repositories: [],
  references: [],
  decisions: [],
  risks: [],
  openQuestions: [],
  evidence: [],
  tickets: [],
};

type Changes = Omit<Partial<DraftAnswer>, "revision"> & { number?: number; content?: Partial<DraftContentView> };
function draft({ number = 9, content = {}, ...rest }: Changes = {}): DraftAnswer {
  const author = { kind: "session", session: "klyro-author-1" } as const;
  return { id: ID, state: "in-review", stateAt: AT, revision: { number, hash: hashOf(number), at: AT, author, summary: "A summary", content: { ...EMPTY, ...content } }, ...rest };
}
const checksOf = (number = 9, rest: Partial<DraftChecksAnswer> = {}): DraftChecksAnswer => ({ draft: ID, number, hash: hashOf(number), errors: [], warnings: [], notRun: [], ...rest });
const challenge = (over: Record<string, unknown> = {}) => ({ options: { challenge: "c" }, content: { draft: ID, revision: 9, hash: hashOf(9), at: "2026-12-28T11:11:11.111Z", ...over } });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let passkey: ReturnType<typeof stubPasskey>;

beforeEach(() => {
  calls = [];
  routes = {
    "GET /api/identity": { signIn: false, passkey: true, signedIn: false, recovery: "" },
    "GET /api/decisions": { decisions: [], passkey: true },
    [`GET ${API}`]: draft(),
    [`GET ${API}/checks`]: checksOf(),
    [`POST ${API}/approve/challenge`]: challenge(),
    [`POST ${API}/approve`]: () => {
      const approved = draft({ state: "approved", approval: { revision: 9, hash: hashOf(9), at: AT, counts: true, changes: [] } });
      routes[`GET ${API}`] = approved;
      return approved;
    },
    [`POST ${API}/return`]: () => (routes[`GET ${API}`] = draft({ state: "draft" })),
  };
  stubStorage();
  stubFetch(
    () => routes,
    () => calls,
  );
  passkey = stubPasskey();
  vi.stubGlobal("scrollTo", () => {});
});

afterEach(() => {
  cleanup();
  removePasskey();
  vi.unstubAllGlobals();
});

async function open(address = PAGE, remote = false) {
  at(address);
  const view = render(<App remote={remote} />);
  await flush();
  return view;
}
const sent = (path: string) => calls.filter((c) => c.path === path);
const posts = () => calls.filter((c) => c.body !== undefined).map((c) => c.path);
const button = (name: string | RegExp) => screen.queryByRole<HTMLButtonElement>("button", { name });
const signButton = () => button(/^Sign and approve/);
const press = (name: string) =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
const main = () => document.querySelector("main") as HTMLElement;
const whole = () => screen.getByRole("region", { name: "The whole revision" });
/** The event stream reports a change of a draft. */
async function event() {
  const before = sent(API).length;
  changed(false, "drafts");
  await waitFor(() => expect(sent(API).length).toBeGreaterThan(before));
  await flush();
}

interface Schema {
  readonly type?: string;
  readonly const?: string;
  readonly enum?: readonly string[];
  readonly oneOf?: readonly Schema[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly items?: Schema;
}

/** Where the page shows each field of the revision: the label over it. A list's place counts from 1. */
const LABELS: Readonly<Record<string, string>> = {
  number: "Revision", hash: "Hash, sha256", at: "Written", "author.session": "Author", summary: "Summary",
  "content.title": "Title", "content.objective": "Objective", "content.background": "Background", "content.approach": "Approach",
  "content.requirements[].id": "Requirements > Requirement # > Id", "content.requirements[].text": "Requirements > Requirement # > Text",
  "content.nonGoals[]": "Out of scope of the track", "content.assumptions[]": "Assumptions",
  "content.repositories[]": "Repositories to change", "content.references[]": "Repositories only read",
  "content.decisions[].decision": "Decisions > Decision # > What was decided", "content.decisions[].reason": "Decisions > Decision # > Reason",
  "content.decisions[].alternatives[].option": "Decisions > Decision # > Alternatives > Alternative # > Option",
  "content.decisions[].alternatives[].whyNot": "Decisions > Decision # > Alternatives > Alternative # > Why not",
  "content.risks[].risk": "Risks > Risk # > What can go wrong", "content.risks[].mitigation": "Risks > Risk # > Mitigation",
  "content.openQuestions[].question": "Open questions > Question # > What is asked", "content.openQuestions[].blocking": "Open questions > Question # > Blocks the plan",
  "content.evidence[].repository": "Evidence > Evidence # > Repository", "content.evidence[].commit": "Evidence > Evidence # > Commit",
  "content.evidence[].path": "Evidence > Evidence # > Path", "content.evidence[].line": "Evidence > Evidence # > Line", "content.evidence[].note": "Evidence > Evidence # > Note",
  "content.tickets[].id": "Ticket # > Id", "content.tickets[].repository": "Ticket # > Repository", "content.tickets[].title": "Ticket # > Title",
  "content.tickets[].problem": "Ticket # > Problem", "content.tickets[].outcome": "Ticket # > Outcome", "content.tickets[].acceptance[]": "Ticket # > Acceptance",
  "content.tickets[].outOfScope[]": "Ticket # > Out of scope of the ticket", "content.tickets[].covers[]": "Ticket # > Covers the requirements", "content.tickets[].dependsOn[]": "Ticket # > Waits for the tickets",
};

interface Leaf {
  readonly path: string;
  readonly places: readonly number[];
  readonly shown: string;
}

/** A value for a schema, two of each list, every text and number its own; `leaves` gets each with its path. */
function filled(schema: Schema, path: string, places: readonly number[], leaves: Leaf[]): unknown {
  const leaf = <T,>(value: T, shown: string): T => {
    leaves.push({ path, places, shown });
    return value;
  };
  if (schema.const !== undefined) return schema.const;
  if (schema.oneOf !== undefined) return filled(schema.oneOf.at(-1) ?? {}, path, places, leaves);
  switch (schema.type) {
    case "object":
      return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, inner]) => [key, filled(inner, path === "" ? key : `${path}.${key}`, places, leaves)]));
    case "array":
      return [1, 2].map((place) => filled(schema.items ?? {}, `${path}[]`, [...places, place], leaves));
    case "boolean":
      return leaf(places.at(-1) === 1, places.at(-1) === 1 ? "Yes" : "No");
    case "integer":
    case "number":
      return leaf(700 + leaves.length, String(700 + leaves.length));
    case "string":
      return leaf(`value-${leaves.length}-end`, `value-${leaves.length}-end`);
    default:
      throw new Error(`the test cannot fill ${path}`);
  }
}

/** The labels an element stands under, from the outside in: headings of a ticket, the kinds of items, and the fields. */
function labelsOver(el: Element): string {
  const out: string[] = [];
  for (let node: Element | null = el; node !== null && !node.matches(".studio-whole"); node = node.parentElement) {
    if (node.matches(".studio-ticket")) out.unshift(node.querySelector("h4")?.textContent ?? "");
    if (node.matches(".studio-items > li")) out.unshift(node.querySelector(":scope > .studio-item")?.textContent ?? "");
    if (node.matches("dd")) out.unshift(node.previousElementSibling?.textContent ?? "");
  }
  return out.join(" > ");
}

/** Each copy of a value that lacks one field, with the field's path. Of a list, its last item loses the field. */
function lacking(value: unknown): ReadonlyArray<readonly [string, unknown]> {
  if (Array.isArray(value)) return lacking(value.at(-1)).map(([path, item]) => [`[]${path}`, [...value.slice(0, -1), item]]);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    const { [key]: _gone, ...rest } = value as Record<string, unknown>;
    return [[`.${key}`, rest] as const, ...lacking(inner).map(([path, changed]) => [`.${key}${path}`, { ...value, [key]: changed }] as const)];
  });
}

describe("an answer that is not whole", () => {
  it("counts as no draft when it lacks any field of the server's schema that is not optional", () => {
    const revision = filled(openapi.components.schemas.Draft.properties.revision as Schema, "", [], []) as DraftAnswer["revision"];
    const answer = { ...draft(), revision, approval: { revision: 8, hash: hashOf(8), at: AT, counts: false, why: "a reason", changes: ["a line"] } };
    expect(isDraft(answer, ID)).toBe(true);
    const taken = lacking(answer).filter(([, changed]) => isDraft(changed as Partial<DraftAnswer>, ID));
    expect(taken.map(([path]) => path)).toEqual([".revision.content.evidence[].line", ".approval", ".approval.why", ".approval.changes"]);
    expect(isDraft({ ...answer, revision: { ...revision, author: { kind: "owner" } } }, ID)).toBe(true);
  });

  it.each([
    ["a list of the plan", { nonGoals: undefined }],
    ["a list within a list", { decisions: [{ decision: "a", reason: "b" }] }],
    ["a list of a ticket", { tickets: [{ id: "a", repository: "o/r", title: "", problem: "", outcome: "", outOfScope: [], covers: [], dependsOn: [] }] }],
    ["a text", { background: undefined }],
  ])("shows the error and no blank page without %s", async (_what, content) => {
    routes[`GET ${API}`] = draft({ content: content as unknown as Partial<DraftContentView> });
    await open();
    expect(screen.getByText("The draft could not be read")).toBeTruthy();
    expect(main().textContent).toContain("the answer was not Klyro's");
    expect(signButton()).toBeNull();
  });

  it("says that the checks failed when one of their lines lacks its message, and lets nothing be signed", async () => {
    routes[`GET ${API}/checks`] = { ...checksOf(), warnings: [{ rule: "a", where: "b" }] };
    await open();
    expect(main().textContent).toContain("the answer was not Klyro's");
    expect(signButton()?.disabled).toBe(true);
  });
});

describe("the whole revision", () => {
  it("shows every field the server's schema has, each under its own label and in its own item", async () => {
    // The document is made from the server's schema (test/api.test.ts), so a field added there without a place on the page fails here.
    const leaves: Leaf[] = [];
    const revision = filled(openapi.components.schemas.Draft.properties.revision as Schema, "", [], leaves) as DraftAnswer["revision"];
    routes[`GET ${API}`] = { ...draft(), revision };
    await open();
    expect(leaves.map((l) => l.path).filter((p) => LABELS[p] === undefined)).toEqual([]);
    expect(new Set(leaves.map((l) => l.path)).size).toBe(Object.keys(LABELS).length);
    // Read once: the page is long, and there are as many fields as values.
    const fields = [...whole().querySelectorAll("dd")].map((dd) => ({ label: labelsOver(dd), text: dd.textContent ?? "", inner: dd.querySelector("dd") === null }));
    for (const { path, places, shown } of leaves) {
      const rest = [...places];
      const label = (LABELS[path] ?? "").replace(/#/g, () => String(rest.shift()));
      const field = fields.filter((f) => f.label === label);
      expect(field, `${path} under ${label}`).toHaveLength(1);
      expect(field[0]?.text, label).toContain(shown);
      if (/^value/.test(shown)) expect(fields.filter((f) => f.inner && f.text.includes(shown)), shown).toHaveLength(1);
    }
  });

  it("folds and hides nothing, and says None for an empty field outside a block of the draft's", async () => {
    await open();
    expect(whole().querySelectorAll("details, [hidden]")).toHaveLength(0);
    const objective = [...whole().querySelectorAll("dt")].find((dt) => dt.textContent === "Objective")?.nextElementSibling;
    expect(objective?.textContent).toBe("None");
    expect(objective?.querySelector(".studio-text")).toBeNull();
  });

  it("shows markup and unseen characters as text, and adds no element for them", async () => {
    const text = "<script>x()</script> [a](https://a.example) https://a.example/i.png \u202e \u200b \u00ad \u{e0041} \ud800 \t";
    routes[`GET ${API}`] = draft({ content: { background: text, approach: "a  b\nc\r\nd\u2028e" } });
    await open();
    const field = (label: string) => [...whole().querySelectorAll("dt")].find((dt) => dt.textContent === label)?.nextElementSibling;
    expect(field("Background")?.textContent).toBe("<script>x()</script> [a](https://a.example) https://a.example/i.png \\u202e \\u200b \\u00ad \\u{e0041} \\ud800 \\u0009");
    expect(field("Background")?.querySelectorAll(".studio-text *")).toHaveLength(0);
    expect(field("Approach")?.textContent).toBe("a  b\nc\\u000d\nd\\u2028e");
    expect(main().querySelectorAll("script, a, img")).toHaveLength(0);
  });

  it("escapes nothing in the browser's own words for the time", async () => {
    const words = vi.spyOn(Date.prototype, "toLocaleString").mockReturnValue("28 декабря 2026\u00a0г. в 12:00");
    await open();
    const written = [...whole().querySelectorAll("dt")].find((dt) => dt.textContent === "Written")?.nextElementSibling?.textContent;
    words.mockRestore();
    expect(written).toBe(`28 декабря 2026\u00a0г. в 12:00, ${AT}`);
  });

  it("keeps a text that poses as a part of the page in its own block", async () => {
    await open();
    const headings = screen.getAllByRole("heading").length;
    cleanup();
    routes[`GET ${API}`] = draft({ content: { objective: "One\nOut of scope\nTwo", background: "None" } });
    await open();
    expect(screen.getAllByRole("heading")).toHaveLength(headings);
    expect(screen.getAllByText((_t, el) => el?.className === "studio-text" && el.textContent === "One\nOut of scope\nTwo")).toHaveLength(2);
    expect(within(whole()).getAllByText("None").filter((el) => el.className === "studio-text")).toHaveLength(1);
  });
});

describe("the parts before it", () => {
  it("shows the objective, the tickets by repository, what is only read, and what is out of scope, in that order", async () => {
    const ticket = (id: string, repository: string) => ({ id, repository, title: `Title ${id}`, problem: "", outcome: "", acceptance: [], outOfScope: [], covers: [], dependsOn: [] });
    routes[`GET ${API}`] = draft({
      content: { objective: "Sleep well", repositories: ["o/server", "o/app"], references: ["o/kit"], nonGoals: ["The digest"], tickets: [ticket("a", "O/Server"), ticket("b", "o/app"), ticket("c", "o/server")] },
    });
    await open();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Approve this draft? Quiet hours");
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Objective", "3 tickets in 2 repositories", "Out of scope", "The checks found nothing", "The whole revision"]);
    const groups = [...(screen.getByRole("heading", { name: "3 tickets in 2 repositories" }).parentElement?.querySelectorAll(".studio-items > li") ?? [])].map((li) => li.textContent);
    expect(groups).toEqual(["o/server2 ticketsTitle aTitle c", "o/app1 ticketTitle b", "o/kitOnly read: it gets no tickets"]);
    expect(document.title).toBe("Studio · Klyro");
    expect(document.querySelector("nav [aria-current]")).toBeNull();
  });

  it("names the command for a terminal, and says that it is not available yet", async () => {
    await open();
    const command = [...document.querySelectorAll("code")].find((code) => code.textContent === `klyro draft approve ${ID}`);
    expect(command?.parentElement?.textContent).toContain(`The command for a terminal, klyro draft approve ${ID}, is not available yet.`);
  });

  it("starts each line of the checks with its word, and lists what could not run", async () => {
    const problem = (message: string) => [{ rule: "r", where: "tickets[0]", message }];
    routes[`GET ${API}/checks`] = checksOf(9, { errors: problem("e\u200b"), notRun: problem("n"), warnings: problem("w") });
    await open();
    expect([...main().querySelectorAll(".studio-check")].map((p) => p.textContent)).toEqual(["Error in tickets[0]: e\\u200b", "Could not run in tickets[0]: n", "Warning in tickets[0]: w"]);
    expect(signButton()?.disabled).toBe(false);
  });

  it.each([
    [["objective", "- old", "+   new\u200b"], "objective- old+   new\\u200b"],
    [[], "Nothing changed since revision 7."],
    [undefined, "Klyro could not work out what changed since revision 7."],
  ])("says what changed since the last approval: %j", async (changes, shown) => {
    routes[`GET ${API}`] = draft({ approval: { revision: 7, hash: hashOf(7), at: AT, counts: false, why: "newer", ...(changes !== undefined ? { changes } : {}) } });
    await open();
    expect(screen.getByRole("heading", { name: "Since you approved revision 7" }).nextElementSibling?.textContent).toBe(shown);
  });

  it("leaves that part out when nothing was approved", async () => {
    await open();
    expect(screen.queryByRole("heading", { name: /^Since you approved/ })).toBeNull();
  });
});

describe("signing", () => {
  it("asks with the hash shown, sends exactly what the challenge named, and says that the revision is approved", async () => {
    await open();
    await press("Sign and approve revision 9");
    await flush();
    expect(sent(`${API}/approve/challenge`).map((c) => c.body)).toEqual([{ hash: hashOf(9) }]);
    expect(sent(`${API}/approve`).map((c) => c.body)).toEqual([{ revision: 9, hash: hashOf(9), at: "2026-12-28T11:11:11.111Z", assertion: { id: "fake-assertion" } }]);
    expect(screen.getByText("You approved revision 9.")).toBeTruthy();
    expect(signButton()).toBeNull();
  });

  it.each([{ draft: "dr-ffffffff" }, { revision: 8 }, { hash: hashOf(8) }])("asks for no passkey when the challenge names %j", async (other) => {
    routes[`POST ${API}/approve/challenge`] = challenge(other);
    await open();
    await press("Sign and approve revision 9");
    await flush();
    expect(passkey.get).not.toHaveBeenCalled();
    expect(sent(`${API}/approve`)).toEqual([]);
    expect(screen.getByRole("alert").textContent).toBe("Nothing was approved: Klyro asked to sign another revision than the one on this page");
  });

  it("keeps the revision that is read when a newer one comes, and signs nothing until that one is shown", async () => {
    const approval = { revision: 7, hash: hashOf(7), at: AT, counts: false, why: "newer" };
    routes[`GET ${API}`] = draft({ content: { objective: "Old aim" }, approval: { ...approval, changes: ["old change"] } });
    await open();
    routes[`GET ${API}`] = draft({ number: 10, content: { objective: "New aim" }, approval: { ...approval, changes: ["new change"] } });
    routes[`GET ${API}/checks`] = checksOf(10);
    await event();
    expect(main().textContent).toContain("Old aim");
    expect(main().textContent).toContain("old change");
    expect(main().textContent).not.toMatch(/New aim|new change/);
    expect(main().textContent).toContain("Revision 10 is newer than the one on this page");
    expect([signButton(), button("Send back")]).toEqual([null, null]);
    await press("Show revision 10");
    await flush();
    expect(main().textContent).toContain("New aim");
    expect(main().textContent).not.toMatch(/Old aim|old change/);
    expect(signButton()?.textContent).toBe("Sign and approve revision 10");
  });

  it("offers a newer revision it had not heard of after the server's 409", async () => {
    await open();
    routes[`GET ${API}`] = draft({ number: 10 });
    routes[`POST ${API}/approve/challenge`] = fail(409, "that is not the newest revision");
    await press("Sign and approve revision 9");
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("Nothing was approved: that is not the newest revision");
    expect(passkey.get).not.toHaveBeenCalled();
    expect(button("Show revision 10")).not.toBeNull();
    expect(signButton()).toBeNull();
  });

  it("offers a newer revision when the checks answer for it", async () => {
    let answerChecks: (answer: DraftChecksAnswer) => void = () => {};
    routes[`GET ${API}/checks`] = () => new Promise<DraftChecksAnswer>((resolve) => (answerChecks = resolve));
    await open();
    routes[`GET ${API}`] = draft({ number: 10 });
    await act(async () => answerChecks(checksOf(10, { warnings: [{ rule: "r", where: "x", message: "of the newer one" }] })));
    await flush();
    expect(button("Show revision 10")).not.toBeNull();
    expect(main().textContent).not.toContain("of the newer one");
  });

  it("waits for the checks, asks for them once for a revision, and again on Check again", async () => {
    let answerChecks: () => void = () => {};
    routes[`GET ${API}/checks`] = () => new Promise((resolve) => (answerChecks = () => resolve(checksOf())));
    await open();
    expect(signButton()?.disabled).toBe(true);
    expect(main().textContent).toContain("You can sign once the checks have answered.");
    await event();
    await act(async () => answerChecks());
    await flush();
    expect(signButton()?.disabled).toBe(false);
    await event();
    expect(sent(`${API}/checks`)).toHaveLength(1);
    routes[`GET ${API}/checks`] = fail(500, "gitleaks\u200b failed");
    await press("Check again");
    await flush();
    expect(sent(`${API}/checks`)).toHaveLength(2);
    expect(signButton()?.disabled).toBe(true);
    expect(main().textContent).toContain("gitleaks\\u200b failed");
    routes[`GET ${API}/checks`] = checksOf();
    await press("Check again");
    await flush();
    expect(signButton()?.disabled).toBe(false);
  });

  it.each<[string, Changes, string]>([
    ["draft", { state: "draft" }, "It is not in review"],
    ["published", { state: "published" }, "The draft is published"],
    ["abandoned", { state: "abandoned" }, "The draft was abandoned"],
    ["approved, and it counts", { state: "approved", approval: { revision: 9, hash: hashOf(9), at: AT, counts: true, changes: [] } }, "the approval counts, so there is nothing to sign"],
  ])("has no Sign button and no Send back when the draft is %s, and says why", async (_what, changes, why) => {
    routes[`GET ${API}`] = draft(changes);
    await open();
    expect([signButton(), button("Send back")]).toEqual([null, null]);
    expect(main().textContent).toContain(why);
  });

  it("signs an approved draft again when the approval does not count, and says why it does not", async () => {
    routes[`GET ${API}`] = draft({ state: "approved", approval: { revision: 9, hash: hashOf(9), at: AT, counts: false, why: "the passkey\u200b changed", changes: [] } });
    await open();
    expect(main().textContent).toContain("the approval does not count: the passkey\\u200b changed.");
    expect(signButton()?.disabled).toBe(false);
    expect(button("Send back")).toBeNull();
  });

  it.each<[string, () => void, string]>([
    ["the prompt is closed", () => void passkey.get.mockRejectedValue(dismissed()), "Nothing was approved: the passkey prompt was closed or timed out"],
    ["the Mac has no passkey", () => void (routes[`POST ${API}/approve/challenge`] = fail(409, "register a passkey first")), "Nothing was approved: register a passkey first"],
    ["the signature is refused", () => void (routes[`POST ${API}/approve`] = fail(403, "wrong signature")), "Nothing was approved: wrong signature"],
    ["the server fails", () => void (routes[`POST ${API}/approve`] = fail(500, "disk full")), "It is not clear whether the revision was approved: disk full"],
    ["the answer is lost", () => void (routes[`POST ${API}/approve`] = () => Promise.reject(new TypeError("network"))), "It is not clear whether the revision was approved: network"],
  ])("says what came of it when %s, and reads the draft again", async (_what, set, said) => {
    await open();
    set();
    const reads = sent(API).length;
    await press("Sign and approve revision 9");
    await flush();
    expect(screen.getByRole("alert").textContent).toBe(said);
    expect(sent(API).length).toBeGreaterThan(reads);
  });
});

describe("loading and failing", () => {
  it("says that it loads, then shows the error alone with Try again", async () => {
    let answer: (value: unknown) => void = () => {};
    routes[`GET ${API}`] = () => new Promise((resolve) => (answer = resolve));
    await open();
    expect(screen.getByText("Loading the draft…")).toBeTruthy();
    routes[`GET ${API}`] = fail(500, "disk\u200b");
    await act(async () => answer({}));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("The draft could not be read");
    expect(main().querySelector(".studio-text")).toBeNull();
    await press("Try again");
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("disk\\u200b");
    routes[`GET ${API}`] = draft();
    await press("Try again");
    await flush();
    expect(signButton()).not.toBeNull();
  });

  it.each([500, 404])("keeps the revision after a later read fails with %i, with Sign off until one succeeds", async (status) => {
    await open();
    routes[`GET ${API}`] = fail(status, "gone");
    await event();
    expect(screen.getByRole("alert").textContent).toContain("This page may be out of date");
    expect(whole()).toBeTruthy();
    expect(signButton()?.disabled).toBe(true);
    routes[`GET ${API}`] = draft();
    await press("Try again");
    await flush();
    expect(signButton()?.disabled).toBe(false);
  });
});

describe("Send back", () => {
  const dialog = () => within(screen.getByRole("dialog"));
  const run = () => dialog().getByRole<HTMLButtonElement>("button", { name: "Send back" });
  const type = (value: string) => act(async () => fill(dialog().getByLabelText(/^Reason/), value));

  it("sends the revision and hash shown with the reason as typed, and off for a blank or too long one", async () => {
    await open();
    await press("Send back");
    expect(run().disabled).toBe(true);
    expect(dialog().getByText(/The command below, in a terminal, sends back the revision that is the newest when it runs\./)).toBeTruthy();
    for (const [reason, off] of [["  \n ", true], ["x".repeat(4_001), true], ["x".repeat(4_000), false], ["  Too big \n", false]] as const) {
      await type(reason);
      expect(run().disabled, String(reason.length)).toBe(off);
    }
    expect(dialog().getByText(/^Runs:/).textContent).toContain(`klyro draft return ${ID} --reason '  Too big`);
    await act(async () => fireEvent.click(run()));
    await flush();
    expect(sent(`${API}/return`).map((c) => c.body)).toEqual([{ revision: 9, hash: hashOf(9), reason: "  Too big \n" }]);
    expect(dialog().getByText("Revision 9 was sent back.")).toBeTruthy();
    await waitFor(() => expect(main().textContent).toContain("It is not in review"));
  });

  it("keeps the reason after a refusal, and says when it is not clear", async () => {
    await open();
    await press("Send back");
    await type(" why ");
    routes[`POST ${API}/return`] = fail(409, "try again\u200b");
    await act(async () => fireEvent.click(run()));
    await flush();
    expect(dialog().getByText("Result: The draft was not sent back: try again\\u200b")).toBeTruthy();
    expect((dialog().getByLabelText(/^Reason/) as HTMLTextAreaElement).value).toBe(" why ");
    routes[`POST ${API}/return`] = fail(500, "disk full");
    const reads = sent(API).length;
    await act(async () => fireEvent.click(run()));
    await flush();
    expect(dialog().getByText("Result: It is not clear whether the draft was sent back: disk full")).toBeTruthy();
    await waitFor(() => expect(sent(API).length).toBeGreaterThan(reads));
    expect(sent(`${API}/return`)).toHaveLength(2);
  });
});

describe("the address", () => {
  it.each(["/studio", "/studio?step=approve", "/studio?draft=&step=approve", `/studio?draft=${ID}`, `/studio?draft=${ID}&step=publish`])("%s opens the Inbox", async (address) => {
    await open(address);
    expect(document.title).toBe("Inbox · Klyro");
    expect(sent(API)).toEqual([]);
  });

  it.each(["../x", "..", "DR-0A1B2C3D", "dr-0A1B2C3D"])("shows no such draft for the id %s, and sends no request for it", async (id) => {
    await open(`/studio?draft=${encodeURIComponent(id)}&step=approve`);
    expect(screen.getByRole("heading", { name: "There is no such draft" })).toBeTruthy();
    expect(calls.filter((c) => c.path.includes("/drafts"))).toEqual([]);
  });

  it("shows no such draft for an unknown id", async () => {
    routes[`GET ${API}`] = fail(404, "no draft");
    await open();
    expect(screen.getByRole("heading", { name: "There is no such draft" })).toBeTruthy();
  });

  it("shows nothing of one draft at the address of another, its dialog included", async () => {
    routes[`GET ${API}`] = draft({ content: { objective: "The first aim" } });
    routes["GET /api/drafts/dr-ffffffff"] = () => new Promise(() => {});
    await open();
    await press("Send back");
    expect(screen.queryByRole("dialog")).not.toBeNull();
    at("/studio?draft=dr-ffffffff&step=approve");
    await act(async () => void dispatchEvent(new PopStateEvent("popstate")));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(main().textContent).toBe("Approve a draftLoading the draft…");
  });
});

describe("over Tailscale", () => {
  it("has no Sign button with remote.full on, says to approve on the Mac, and sends back", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
    await open(PAGE, true);
    expect(signButton()).toBeNull();
    expect(main().textContent).toContain("Approve it on Klyro's Mac");
    await press("Send back");
    const dialog = within(screen.getByRole("dialog"));
    await act(async () => fill(dialog.getByLabelText(/^Reason/), "no"));
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Send back" })));
    await flush();
    expect(posts()).toEqual([`${API}/return`]);
  });

  it("opens the Inbox with remote.full off", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true };
    await open(PAGE, true);
    expect(document.title).toBe("Inbox · Klyro");
    expect(sent(API)).toEqual([]);
  });
});
