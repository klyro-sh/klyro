/** Where a log line goes when no log is given. */
export function toStandardError(line: string): void {
  process.stderr.write(`${line}\n`);
}
