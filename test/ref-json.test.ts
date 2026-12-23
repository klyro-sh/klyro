import { expect, it } from "vitest";
import { refsAsJson, ticketRefJson } from "../src/github/ref-json.js";
import { parseTicketRef } from "../src/refs.js";

it("gives a GitHub ref as its parts and a Linear one as an object that names its provider, both ways the same", () => {
  const github = parseTicketRef("o/r#7");
  const linear = parseTicketRef("linear:example:o/r:APP-7");
  expect(ticketRefJson(github)).toEqual({ owner: "o", repo: "r", number: 7 });
  expect(ticketRefJson(linear)).toEqual({ kind: "ticket", provider: "linear", key: "linear:example:o/r:APP-7" });
  for (const ref of [github, linear]) expect(JSON.parse(JSON.stringify({ ref }, refsAsJson))).toEqual({ ref: ticketRefJson(ref) });
});
