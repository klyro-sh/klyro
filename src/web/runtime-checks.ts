import type { KlyroConfig } from "../config.js";
import type { RuntimeStatus } from "./shared-runtime-status.js";

/** Checks every configured runtime of `config`; `force` asks each program again, whatever is kept. */
export type CheckRuntimes = (config: KlyroConfig, force: boolean) => Promise<readonly RuntimeStatus[]>;

interface Running {
  readonly config: string;
  readonly force: boolean;
  readonly rows: Promise<readonly RuntimeStatus[]>;
}

/**
 * Lets reads of the runtimes' status share a check in flight, so many reads
 * do not start many programs. An unforced read shares any check, a forced one
 * only a forced one, and none a check that started from another config.
 */
export class RuntimeChecks {
  private readonly running = new Set<Running>();

  constructor(private readonly check: CheckRuntimes) {}

  read(config: KlyroConfig, force: boolean): Promise<readonly RuntimeStatus[]> {
    const key = JSON.stringify(config);
    const same = [...this.running].filter((r) => r.config === key);
    const shared = same.find((r) => r.force) ?? (force ? undefined : same[0]);
    if (shared !== undefined) return shared.rows;
    const started: Running = { config: key, force, rows: this.check(config, force).finally(() => this.running.delete(started)) };
    this.running.add(started);
    return started.rows;
  }
}
