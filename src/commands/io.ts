/** Runs a program attached to this terminal, without a shell, and resolves with its exit code; `env` adds variables to this process's own. */
export type Interactive = (argv: readonly string[], env?: Readonly<Record<string, string>>) => Promise<number>;

/** What a command writes to and how it reports a failure. */
export interface CommandIo {
  readonly out: (text: string) => void;
  /** Marks the run as failed without stopping it. */
  readonly fail: () => void;
}

/** The same for a command that also writes to standard error. */
export interface ErrIo extends CommandIo {
  readonly err: (text: string) => void;
}

/** Writes a line to the command's standard error. */
export function errLine(io: Pick<ErrIo, "err">): (line: string) => void {
  return (line) => io.err(`${line}\n`);
}
