import type * as fsutil from "../src/fsutil.js";

/** When armed (`failOn` > 0), the `failOn`th write of a decision file fails with "disk full". */
export interface DiskFault {
  failOn: number;
  writes: number;
}

/**
 * The fsutil module with `writeFileAtomic` failing as `disk` says. Use it as
 * the factory of `vi.mock("../src/fsutil.js", …)`; vi.mock is hoisted, so
 * each suite keeps its own call and imports this file inside the factory.
 */
export async function failingDecisionWrites(disk: DiskFault, importOriginal: () => Promise<typeof fsutil>): Promise<typeof fsutil> {
  const real = await importOriginal();
  return {
    ...real,
    writeFileAtomic: async (...args: Parameters<typeof real.writeFileAtomic>) => {
      if (disk.failOn > 0 && args[0].includes("/decisions/") && ++disk.writes === disk.failOn) throw new Error("disk full");
      return real.writeFileAtomic(...args);
    },
  };
}
