import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** What Klyro reads from a transcript line; everything else in it stays unread. Claude Code writes it, so no type here is checked. */
export interface TranscriptLine {
  readonly type?: string;
  readonly timestamp?: string;
  readonly requestId?: string;
  readonly cwd?: string;
  /** The Claude Code session that wrote the line; a resume keeps its id. */
  readonly sessionId?: string;
  readonly message?: {
    readonly id?: string;
    readonly usage?: {
      readonly input_tokens?: number;
      readonly cache_creation_input_tokens?: number;
      readonly cache_read_input_tokens?: number;
      readonly output_tokens?: number;
    };
  };
}

export interface TranscriptFile {
  readonly file: string;
  /** The id of the session that wrote it, or that started the helper that did. */
  readonly session: string;
  /** Written by a helper agent the session started. */
  readonly helper: boolean;
}

/** Claude Code names a project's folder after its path, with every character other than a letter or digit turned into `-`. */
export function projectFolderName(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * The transcripts in one project folder: each session's own
 * (`<session>.jsonl`), and those of the helpers it started
 * (`<session>/subagents/*.jsonl`). A folder that cannot be listed counts as
 * empty; `onError` hears why.
 */
export async function listTranscripts(dir: string, onError: (error: unknown) => void = () => {}): Promise<TranscriptFile[]> {
  const failed = (error: unknown) => {
    onError(error);
    return [];
  };
  const files: TranscriptFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(failed)) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push({ file: join(dir, entry.name), session: entry.name.slice(0, -".jsonl".length), helper: false });
    if (entry.isDirectory()) {
      const sub = join(dir, entry.name, "subagents");
      for (const name of await readdir(sub).catch(failed)) if (name.endsWith(".jsonl")) files.push({ file: join(sub, name), session: entry.name, helper: true });
    }
  }
  return files;
}

/** One line of a transcript, or undefined when it is not a JSON object. */
export function parseTranscriptLine(line: string): TranscriptLine | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as TranscriptLine) : undefined;
  } catch {
    return undefined;
  }
}
