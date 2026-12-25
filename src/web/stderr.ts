/** Where the web servers write a log line when they are given no log. */
export function toStandardError(line: string): void {
  process.stderr.write(`${line}\n`);
}
