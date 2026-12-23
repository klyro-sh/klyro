// @vitest-environment happy-dom
// The in-page functions of ./zuke webcheck that check the look (web/e2e/page-checks.ts), over a page built here.
import { afterEach, describe, expect, it, vi } from "vitest";
import { controlHeights, controlHeightToken, flagGaps, fontMissing, healthLinkUnderline, listDetailState } from "../e2e/page-checks";

const ownFonts = Object.getOwnPropertyDescriptor(document, "fonts");

afterEach(() => {
  vi.restoreAllMocks();
  // withFaces puts its own document.fonts in place.
  if (ownFonts) Object.defineProperty(document, "fonts", ownFonts);
  else Reflect.deleteProperty(document, "fonts");
  document.body.innerHTML = "";
  document.body.removeAttribute("style");
});

/** Gives each element the box its data-box names, "left,top,width,height"; happy-dom lays nothing out. */
function layOut(html: string): void {
  document.body.innerHTML = html;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [x = 0, y = 0, w = 0, h = 0] = (this.getAttribute("data-box") ?? "0,0,0,0").split(",").map(Number);
    return new DOMRect(x, y, w, h);
  });
}

describe("controlHeights", () => {
  it("names each kind of control, and leaves out what has no height of its own", () => {
    const box = 'data-box="0,0,50,20"';
    layOut(
      [
        `<button ${box}>a</button><button class="k-button" ${box}>b</button>`,
        `<button class="k-button k-button-sm" ${box}>c</button><button class="small-button" ${box}>d</button>`,
        `<button class="k-icon-button" ${box}>e</button><button class="k-icon-button k-icon-button-sm" ${box}>f</button>`,
        `<input type="checkbox" class="k-toggle" ${box}><input type="checkbox" ${box}><input type="radio" class="k-checkbox" ${box}>`,
        `<input ${box}><input type="number" ${box}><input type="time" ${box}><select ${box}></select>`,
        `<input type="range" ${box}><input type="file" ${box}><textarea ${box}></textarea><button class="k-tab" ${box}>g</button><button class="k-menu-item" ${box}>h</button>`,
        "<button>not laid out</button>",
      ].join(""),
    );
    const found = controlHeights();
    expect(found.map((c) => c.kind)).toEqual(
      ["button", "button", "small-button", "small-button", "icon-button", "icon-button-sm", "toggle", "checkbox", "radio", "field", "field", "field", "field"],
    );
    expect(found[1]).toEqual({ kind: "button", selector: 'button.k-button "b"', height: 20 });
  });

  it("finds a link row as its own kind, and a small text button as a button", () => {
    const box = 'data-box="0,0,50,20"';
    layOut(
      [
        `<a class="k-link-row" href="/board" ${box}>Now</a><a href="/board" ${box}>a plain link</a><div class="k-link-unsafe" ${box}>PR</div>`,
        `<button class="k-button k-button-text k-button-sm" ${box}>b</button><button class="k-button k-button-text-danger k-button-sm" ${box}>c</button>`,
      ].join(""),
    );
    const found = controlHeights();
    expect(found.map((c) => c.kind)).toEqual(["link-row", "button", "button"]);
    expect(found[0]).toEqual({ kind: "link-row", selector: 'a.k-link-row "Now"', height: 20 });
  });
});

describe("controlHeightToken", () => {
  it("answers the page's --control-height, and nothing when no stylesheet sets it", () => {
    expect(controlHeightToken()).toBe("");
    document.documentElement.style.setProperty("--control-height", " 46px ");
    try {
      expect(controlHeightToken()).toBe("46px");
    } finally {
      document.documentElement.removeAttribute("style");
    }
  });
});

describe("flagGaps", () => {
  const card = (...boxes: string[]) => `<span class="now-ticket-flags">${boxes.map((b, i) => `<span data-box="${b}">f${i}</span>`).join("")}</span>`;

  it("passes flags 8px apart side by side and one above the other", () => {
    layOut(card("0,0,40,10", "48,0,40,10", "0,18,40,10"));
    expect(flagGaps()).toEqual([]);
  });

  it("names flags that stand too close either way", () => {
    layOut(card("0,0,40,10", "44,0,40,10", "0,12,40,10"));
    expect(flagGaps().map((p) => p.detail)).toEqual(['"f0" and "f1" are 4.0px apart', '"f1" and "f2" are 2.0px apart']);
  });

  it("fails a page with no two flags side by side", () => {
    layOut(card("0,0,40,10") + card("0,0,40,10", "0,18,40,10"));
    expect(flagGaps().map((p) => p.detail)).toEqual(["no two flags side by side"]);
  });
});

describe("fontMissing", () => {
  const withFaces = (...faces: Array<{ family: string; status: string }>) => Object.defineProperty(document, "fonts", { value: new Set(faces), configurable: true });

  it("passes a page set in Archivo whose face has loaded", () => {
    withFaces({ family: '"Archivo"', status: "loaded" });
    document.body.style.fontFamily = "Archivo, sans-serif";
    expect(fontMissing()).toEqual([]);
  });

  it("names a face that did not load, and a page set in another font", () => {
    withFaces({ family: "Archivo", status: "error" });
    document.body.style.fontFamily = "Arial, Archivo";
    expect(fontMissing().map((p) => p.selector)).toEqual(["body", "document.fonts"]);
  });
});

describe("healthLinkUnderline", () => {
  const page = (style: string) => `<section aria-labelledby="health-summary"><p><a href="/system?tab=health" style="${style}">Every check</a></p></section>`;

  it("passes an underlined link and names one without, or a missing one", () => {
    layOut(page("text-decoration-line: underline"));
    expect(healthLinkUnderline()).toEqual([]);
    layOut(page("text-decoration-line: none"));
    expect(healthLinkUnderline().map((p) => p.detail)).toEqual(["text-decoration-line is none"]);
    layOut("");
    expect(healthLinkUnderline()).toHaveLength(1);
  });
});

describe("listDetailState", () => {
  /** A demo as /design shows it; an open item is a side panel at `item`. */
  const page = (list: string, item?: { box: string; back: string; close: string }) =>
    `<section class="design-component"><h3>ListRow</h3><figure class="design-demo"><figcaption>chosen</figcaption></figure></section>
    <section class="design-component"><h3>ListDetail</h3><figure class="design-demo"><figcaption>chosen</figcaption><div class="k-list-detail">
      <section class="k-list-detail-list" data-box="${list}"><button class="k-row">a</button><button class="k-row">b</button></section>
      ${item === undefined ? "" : `<div class="k-list-detail-item" data-box="${item.box}"><button class="k-list-detail-back" data-box="${item.back}">Back</button><button class="k-side-panel-close" data-box="${item.close}">Close</button></div>`}
    </div></figure></section>`;

  it("reads a list alone, and nothing for a demo that is not there", () => {
    layOut(page("0,0,300,200"));
    expect(listDetailState("chosen")).toEqual({ listShown: true, listWidth: 300, open: false, beside: false, backShown: false, closeShown: false, focus: "body", chosen: null });
    expect(listDetailState("panel open")).toBeNull();
    layOut("");
    expect(listDetailState("chosen")).toBeNull();
  });

  it("tells an item beside its list from one that took its place, and one below it", () => {
    layOut(page("0,0,300,200", { box: "300,0,500,400", back: "0,0,0,0", close: "700,0,44,40" }));
    expect(listDetailState("chosen")).toMatchObject({ listShown: true, open: true, beside: true, backShown: false, closeShown: true });
    layOut(page("0,0,0,0", { box: "0,0,360,400", back: "0,0,44,46", close: "0,0,0,0" }));
    expect(listDetailState("chosen")).toMatchObject({ listShown: false, open: true, backShown: true, closeShown: false });
    layOut(page("0,0,300,200", { box: "0,200,300,400", back: "0,200,44,46", close: "0,0,0,0" }));
    expect(listDetailState("chosen")).toMatchObject({ beside: false });
  });

  it("names where the focus is", () => {
    layOut(page("0,0,300,200", { box: "300,0,500,400", back: "300,0,44,46", close: "700,0,44,40" }));
    for (const [selector, name] of [
      [".k-row:nth-child(2)", "row 2"],
      [".k-list-detail-back", "Back"],
      [".k-side-panel-close", "Close"],
    ] as const) {
      document.querySelector<HTMLElement>(`.k-list-detail ${selector}`)?.focus();
      expect(listDetailState("chosen")?.focus).toBe(name);
    }
  });
});
