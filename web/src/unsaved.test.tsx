// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createUnsaved } from "./unsaved";

afterEach(() => vi.unstubAllGlobals());

function browserAsks(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  dispatchEvent(event);
  return event.defaultPrevented;
}

it("adds up what each caller holds under its place, and a caller takes back only its own", () => {
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const { hold, mayLeave } = createUnsaved();
  const first = hold("Settings", 2);
  const second = hold("Notes", 1);
  expect(mayLeave()).toBe(false);
  expect(confirm).toHaveBeenLastCalledWith("Leave Settings and Notes? 3 unsaved changes will be lost.");
  first();
  expect(mayLeave()).toBe(false);
  expect(confirm).toHaveBeenLastCalledWith("Leave Notes? 1 unsaved change will be lost.");
  expect(browserAsks()).toBe(true);
  second();
  confirm.mockClear();
  expect(mayLeave()).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(browserAsks()).toBe(false);
});
