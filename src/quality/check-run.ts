import type { CheckRunAnnotation, CheckRunOutput } from "../github/app.js";
import { cut } from "../text.js";
import { type CheckKind, dispositionText, type Finding, inline } from "./report.js";

/** GitHub's limit on a check run's summary is 65,535 characters; bytes are kept under it with room to spare. */
export const SUMMARY_MAX_BYTES = 65_000;

/** The last line of a summary cut to fit. */
export const SUMMARY_CUT_NOTE = "The rest is in the PR body's Security and review section.";

const LEVEL: Readonly<Record<Finding["severity"], CheckRunAnnotation["annotation_level"]>> = {
  critical: "failure",
  high: "failure",
  medium: "warning",
  low: "notice",
};

/** `text` cut to at most `max` UTF-8 bytes on a character boundary, ending with the cut note when cut. */
function cutBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  const note = `\n\n${SUMMARY_CUT_NOTE}`;
  let budget = max - Buffer.byteLength(note, "utf8");
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (size > budget) break;
    budget -= size;
    end += char.length;
  }
  return `${text.slice(0, end)}${note}`;
}

/**
 * A quality gate block as a check run's output: the block's heading as the
 * title, the block as the summary, and one annotation per finding that names
 * a line. Proof passes no findings.
 */
export function checkRunOutput(kind: Exclude<CheckKind, "scenario">, block: string, findings: readonly Finding[] = []): CheckRunOutput {
  const firstLine = block.split("\n", 1)[0] ?? "";
  const annotations = kind === "proof" ? [] : findings.flatMap((f): CheckRunAnnotation[] =>
    f.line === undefined
      ? []
      : [
          {
            path: f.file,
            start_line: f.line,
            end_line: f.line,
            annotation_level: LEVEL[f.severity],
            title: `${f.id} ${f.severity}`,
            message: inline(`${f.title} ${dispositionText(f)}`, 1000),
          },
        ],
  );
  return { title: cut(firstLine.replace(/^### /, ""), 200), summary: cutBytes(block, SUMMARY_MAX_BYTES), annotations };
}
