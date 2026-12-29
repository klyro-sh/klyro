import type * as fsutil from "../src/fsutil.js";

/*
 * The fsutil module with `writeFileAtomic` failing for some files. Use one of
 * the functions below as the factory of `vi.mock("../src/fsutil.js", …)`;
 * vi.mock is hoisted, so each suite keeps its own call and imports this file
 * inside the factory.
 */

type Original = () => Promise<typeof fsutil>;

/** When armed (`failOn` > 0), the `failOn`th write of a decision file fails with "disk full". */
export interface DiskFault {
  failOn: number;
  writes: number;
}

export function failingDecisionWrites(disk: DiskFault, importOriginal: Original): Promise<typeof fsutil> {
  return failingWrites((file) => disk.failOn > 0 && file.includes("/decisions/") && ++disk.writes === disk.failOn, importOriginal);
}

/** While `disk.full`, every write of the file of the app's phones fails with "disk full". */
export function failingPhoneWrites(disk: { readonly full: boolean }, importOriginal: Original): Promise<typeof fsutil> {
  return failingWrites((file) => disk.full && file.endsWith("/push-phones.json"), importOriginal);
}

async function failingWrites(fails: (file: string) => boolean, importOriginal: Original): Promise<typeof fsutil> {
  const real = await importOriginal();
  return {
    ...real,
    writeFileAtomic: async (...args: Parameters<typeof real.writeFileAtomic>) => {
      if (fails(args[0])) throw new Error("disk full");
      return real.writeFileAtomic(...args);
    },
  };
}
