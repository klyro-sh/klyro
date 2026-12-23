import { expect, it, vi } from "vitest";
import { retryingOnce } from "../src/once.js";

it("loads once for calls at the same time and later ones", async () => {
  const load = vi.fn(async () => ({}));
  const get = retryingOnce(load);
  const [a, b] = await Promise.all([get(), get()]);
  expect(a).toBe(b);
  expect(await get()).toBe(a);
  expect(load).toHaveBeenCalledTimes(1);
});

it("does not keep a failure", async () => {
  const load = vi.fn(async () => "read").mockRejectedValueOnce(new Error("signed out"));
  const get = retryingOnce(load);
  await expect(get()).rejects.toThrow("signed out");
  expect(await get()).toBe("read");
  expect(await get()).toBe("read");
  expect(load).toHaveBeenCalledTimes(2);
});
