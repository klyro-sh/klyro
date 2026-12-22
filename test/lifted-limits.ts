type Limits = Record<keyof typeof import("../src/plugin/command-limits.js"), number>;

/** Whether the guard's length limits are lifted: a test file makes one with `vi.hoisted`. */
export interface LimitsFlag {
  lifted: boolean;
}

/** The `vi.mock` factory for src/plugin/command-limits.js: the real limits, or none while the flag is set. */
export async function liftableLimits(flag: LimitsFlag, importOriginal: <T>() => Promise<T>): Promise<Limits> {
  const real = await importOriginal<Limits>();
  return {
    get MAX_READING_LENGTH() {
      return flag.lifted ? Infinity : real.MAX_READING_LENGTH;
    },
    get MAX_COMMAND_LENGTH() {
      return flag.lifted ? Infinity : real.MAX_COMMAND_LENGTH;
    },
  };
}

/** Runs one synchronous call with the limits lifted. */
export function withoutLimits<T>(flag: LimitsFlag, call: () => T): T {
  flag.lifted = true;
  try {
    return call();
  } finally {
    flag.lifted = false;
  }
}
