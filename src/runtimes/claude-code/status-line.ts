import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type Clock, DAY } from "../../clock.js";
import { writeFileAtomic } from "../../fsutil.js";
import type { Env, KlyroPaths } from "../../paths.js";
import type { WeeklyUsage } from "../types.js";
import { CLAUDE_CODE_CONFIG_VARIABLE } from "./credentials.js";

/**
 * The status line command of Klyro's own Claude Code sessions (`klyro hook
 * status-line`, set in settings.ts). Claude Code tells how much of the weekly
 * usage is spent to the status line alone, as JSON on stdin, so this command
 * records it and then runs the owner's own status line, whose output and exit
 * code pass through unchanged.
 * https://code.claude.com/docs/en/statusline
 */

/** Set for the owner's command, so that one that names Klyro's own does not start itself again and again. */
const NESTED_VARIABLE = "KLYRO_STATUS_LINE";

/** The most of stdin that is parsed: Claude Code's JSON is a few KB. The owner's command gets all of it, whatever its size. */
const MAX_PARSED_BYTES = 1024 * 1024;

const MINUTE = 60_000;
/** The farthest a week's reset can lie ahead, with a day to spare. */
const MAX_RESET_AHEAD = 8 * DAY;
/** A record that no session confirmed for this long gives way to any report. */
const UNCONFIRMED_AFTER = 60 * MINUTE;
/** The same report again writes nothing for this long. */
const CONFIRM_EVERY = 5 * MINUTE;
/** Two resets this close are the same one. */
const SAME_RESET = MINUTE;

const reportSchema = z.object({
  rate_limits: z.object({ seven_day: z.object({ used_percentage: z.number().min(0), resets_at: z.number() }) }),
});
const recordSchema = z.strictObject({ version: z.literal(1), usedPercent: z.number().min(0), resetsAt: z.number(), at: z.number() });
const ownerSchema = z.object({ statusLine: z.object({ type: z.literal("command"), command: z.string().min(1) }) });

type Report = Pick<WeeklyUsage, "usedPercent" | "resetsAt">;

export function weeklyUsageFile(stateDir: string): string {
  return join(stateDir, "weekly-usage.json");
}

/** The value in a JSON text; undefined when it is none, so that no error quotes the text. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The record as it is on disk; undefined when it is missing, unreadable or invalid. */
async function readRecord(stateDir: string): Promise<WeeklyUsage | undefined> {
  const text = await readFile(weeklyUsageFile(stateDir), "utf8").catch(() => "");
  const record = recordSchema.safeParse(parseJson(text));
  if (!record.success) return undefined;
  const { usedPercent, resetsAt, at } = record.data;
  return { usedPercent, resetsAt, at };
}

/** The weekly usage Klyro's sessions last reported; undefined without a valid record, and once its week is over. */
export async function claudeWeeklyUsage(stateDir: string, now: number): Promise<WeeklyUsage | undefined> {
  const record = await readRecord(stateDir);
  return record !== undefined && record.resetsAt > now ? record : undefined;
}

/** The weekly usage in Claude Code's JSON; undefined when there is none that makes sense. */
function reportIn(input: Buffer, now: number): Report | undefined {
  if (input.length > MAX_PARSED_BYTES) return undefined;
  const parsed = reportSchema.safeParse(parseJson(input.toString("utf8")));
  if (!parsed.success) return undefined;
  const { used_percentage: usedPercent, resets_at: seconds } = parsed.data.rate_limits.seven_day;
  const resetsAt = seconds * 1_000;
  return resetsAt > now && resetsAt <= now + MAX_RESET_AHEAD ? { usedPercent, resetsAt } : undefined;
}

/**
 * Whether the report replaces the record. An idle session repeats an old,
 * lower number, so a lower one counts only once nobody confirms the record.
 */
function replaces(report: Report, record: WeeklyUsage | undefined, now: number): boolean {
  if (record === undefined || record.resetsAt <= now) return true;
  const age = now - record.at;
  if (age < 0 || age > UNCONFIRMED_AFTER) return true;
  if (report.usedPercent !== record.usedPercent) return report.usedPercent > record.usedPercent;
  return age > CONFIRM_EVERY || Math.abs(report.resetsAt - record.resetsAt) > SAME_RESET;
}

/** Records the weekly usage in `input`. Never fails: the status line must not depend on it. */
async function recordUsage(stateDir: string, input: Buffer, now: number): Promise<void> {
  try {
    const report = reportIn(input, now);
    if (report === undefined || !replaces(report, await readRecord(stateDir), now)) return;
    await writeFileAtomic(weeklyUsageFile(stateDir), `${JSON.stringify({ version: 1, ...report, at: now })}\n`);
  } catch {
    // The next report tries again.
  }
}

/** The command of the owner's own status line, from their user settings. Nothing else of that file is kept: its `env` can hold keys. */
async function ownerCommand(env: Env): Promise<string | undefined> {
  const folder = env[CLAUDE_CODE_CONFIG_VARIABLE] || join(homedir(), ".claude");
  const text = await readFile(join(folder, "settings.json"), "utf8").catch(() => "");
  const settings = ownerSchema.safeParse(parseJson(text));
  return settings.success ? settings.data.statusLine.command : undefined;
}

const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/**
 * The signals this process gets while a status line runs: Claude Code stops
 * one that is still running when the next is due. Each goes on to the command
 * that runs, if any, and nothing stronger is ever sent.
 */
class Signals {
  /** True once a signal came: no command starts any more. */
  stopped = false;
  /** True when a signal came while no command ran. */
  unheard = false;
  /** Sends a signal to the command that runs; unset while none does. */
  forward: ((signal: NodeJS.Signals) => void) | undefined;
  /** Ends the read of stdin. */
  endInput: (() => void) | undefined;

  private readonly take = (signal: NodeJS.Signals): void => {
    this.stopped = true;
    if (this.forward !== undefined) return this.forward(signal);
    this.unheard = true;
    this.endInput?.();
  };

  listen(): void {
    for (const signal of SIGNALS) process.on(signal, this.take);
  }

  close(): void {
    for (const signal of SIGNALS) process.off(signal, this.take);
  }
}

/** Every byte of `stdin`, or those that came until a signal or a read error. */
async function readInput(stdin: StatusLineInput, signals: Signals): Promise<Buffer> {
  const chunks: Buffer[] = [];
  signals.endInput = () => stdin.destroy();
  try {
    if (stdin.isTTY !== true) for await (const chunk of stdin) chunks.push(chunk as Buffer);
  } catch {
    // A destroyed stream ends the loop with an error.
  }
  signals.endInput = undefined;
  return Buffer.concat(chunks);
}

/**
 * Runs the owner's status line on the same bytes and resolves to its exit
 * code. It uses `spawn` and not the Runner (src/exec.ts), which buffers and
 * decodes the output.
 */
function runOwner(command: string, input: Buffer, env: Env, signals: Signals): Promise<number> {
  return new Promise((resolve) => {
    try {
      const child = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "inherit", "inherit"], env: { ...env, [NESTED_VARIABLE]: "1" } });
      const end = (code: number) => {
        signals.forward = undefined;
        // A program it left behind may hold the pipe open, which would keep this process.
        child.stdin.destroy();
        resolve(code);
      };
      signals.forward = (signal) => void child.kill(signal);
      child.on("error", () => end(1));
      child.on("exit", (code) => end(code ?? 1));
      // A command that does not read its stdin is no error.
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    } catch {
      // A command that cannot be started at all, such as one with a NUL byte: the error would quote it.
      resolve(1);
    }
  });
}

/** What a status line reads: a stream of buffers that a signal can end. */
export interface StatusLineInput extends AsyncIterable<unknown> {
  readonly isTTY?: boolean;
  destroy(): unknown;
}

export interface StatusLineDeps {
  readonly env: Env;
  readonly paths: Pick<KlyroPaths, "stateDir">;
  readonly clock: Pick<Clock, "now">;
  /** The runtime kind that sent the call; Claude Code's when unset. Another kind has no such command. */
  readonly kind?: string | undefined;
  /** Defaults to the process's own; not touched when there is nothing to do. */
  readonly stdin?: StatusLineInput;
}

/** Runs `klyro hook status-line`. It never throws, and sets `process.exitCode` when that is not 0. */
export async function runStatusLine({ env, paths, clock, kind = "claude-code", stdin }: StatusLineDeps): Promise<void> {
  if (kind !== "claude-code" || env[NESTED_VARIABLE] !== undefined) return;
  const signals = new Signals();
  // Before the first read, so that a signal finds either no input taken or a handler.
  signals.listen();
  try {
    const input = await readInput(stdin ?? process.stdin, signals);
    let code = 0;
    if (!signals.stopped) {
      const owner = async () => {
        const command = await ownerCommand(env);
        if (command !== undefined && !signals.stopped) code = await runOwner(command, input, env, signals);
      };
      await Promise.all([recordUsage(paths.stateDir, input, clock.now()), owner()]);
    }
    if (signals.unheard) code = 1;
    if (code !== 0) process.exitCode = code;
  } finally {
    signals.close();
  }
}
