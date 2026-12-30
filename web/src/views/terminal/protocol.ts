import { duration, type RelatedLink, type SessionRow, type WorkerCount } from "../../../../src/web/shared";

/** The width up to which tokens.css and components.css lay the page out for a phone. */
export const PHONE_QUERY = "(max-width: 720px)";

/** Waits between reconnects to a session's terminal; the last one repeats. */
export const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

export function backoff(attempt: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempt, 0), BACKOFF_MS.length - 1)] ?? 15_000;
}

/** Keys and pastes go to the server in pieces of at most this many bytes. */
export const INPUT_CHUNK = 64 * 1024;

export function chunks(bytes: Uint8Array<ArrayBuffer>, size = INPUT_CHUNK): Uint8Array<ArrayBuffer>[] {
  const out: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size));
  return out;
}

/** The session's terminal socket on the page's own origin. */
export function terminalUrl(page: { protocol: string; host: string }, name: string): string {
  return `${page.protocol === "https:" ? "wss:" : "ws:"}//${page.host}/api/v1/sessions/${encodeURIComponent(name)}/terminal`;
}

/** The socket of one started sign-in, to a runtime or to GitHub, on the page's own origin. The run opens it once. */
export function signInTerminalUrl(page: { protocol: string; host: string }, run: string): string {
  return `${page.protocol === "https:" ? "wss:" : "ws:"}//${page.host}/api/v1/admin/runtime-sign-in/${encodeURIComponent(run)}/terminal`;
}

export const SCREEN_POLL_MS = 1_000;

export function screenPath(name: string, ansi: boolean): string {
  return `/api/v1/sessions/${encodeURIComponent(name)}/screen${ansi ? "?ansi=1" : ""}`;
}

/** The header's links, from the server's related list: a manager's track or a worker's ticket, and the PR; only https URLs. */
export function paneLinks(row: SessionRow): { issue?: string; pr?: string } {
  const related: readonly RelatedLink[] = row.related ?? [];
  const issue = httpsOnly(related.find((r) => r.kind === (row.role === "manager" ? "track" : "ticket"))?.href);
  const pr = httpsOnly(related.find((r) => r.kind === "change")?.href);
  return { ...(issue !== undefined ? { issue } : {}), ...(pr !== undefined ? { pr } : {}) };
}

function httpsOnly(href: string | undefined): string | undefined {
  if (href === undefined) return undefined;
  try {
    return new URL(href).protocol === "https:" ? href : undefined;
  } catch {
    return undefined;
  }
}

export interface TrackGroup {
  /** The track as `owner/repo#n`, or undefined for sessions of no track (the triage). */
  readonly track: string | undefined;
  readonly sessions: readonly SessionRow[];
}

/** Sessions by track, tracks in name order, each manager first; sessions with no track last. */
export function groupByTrack(rows: readonly SessionRow[]): TrackGroup[] {
  const groups = new Map<string | undefined, SessionRow[]>();
  for (const row of rows) {
    const list = groups.get(row.track) ?? [];
    list.push(row);
    groups.set(row.track, list);
  }
  const order = (a: SessionRow, b: SessionRow) => (a.role === "manager" ? 0 : 1) - (b.role === "manager" ? 0 : 1) || a.name.localeCompare(b.name);
  return [...groups.entries()]
    .sort(([a], [b]) => (a === undefined ? 1 : b === undefined ? -1 : a.localeCompare(b)))
    .map(([track, sessions]) => ({ track, sessions: sessions.sort(order) }));
}

export const STORED_SESSION = "klyro.session";

/** The session to show: the one the address asks for, else the one last shown; only a listed one, and never another than the one asked for. */
export function chooseSession(rows: readonly SessionRow[], asked: string | undefined, stored: string | null): string | undefined {
  const name = asked ?? stored;
  return rows.find((r) => r.name === name)?.name;
}

export type SessionDot = "good" | "warn" | "bad" | "idle";

const ended = (state: string | undefined) => state === "exited" || state === "gone";

/** Whether the session has ended, by tmux or by the session watch. */
export function sessionEnded(row: SessionRow): boolean {
  return ended(row.state) || ended(row.activity?.state);
}

/** What a session does, in words, and its dot: the Sessions page's row and header. The server's `detail` is not in it. */
export function sessionState(row: SessionRow, now: number): { words: string; dot: SessionDot } {
  const doing = row.activity?.state;
  const since = Date.parse(row.activity?.since ?? "");
  const time = Number.isNaN(since) ? undefined : duration(now - since);
  const lasting = (words: string) => (time === undefined ? words : `${words}, for ${time}`);
  if (sessionEnded(row)) return { words: "Ended", dot: "idle" };
  switch (doing) {
    case "working":
      // No time: its `since` is the last sign of life, not the start of the work.
      return { words: "Working", dot: "good" };
    case "waiting-permission":
      return { words: lasting("Waiting for permission"), dot: "warn" };
    case "waiting-input":
      return { words: lasting("Waiting for an answer"), dot: "warn" };
    case "waiting-manager":
      return { words: lasting("Waiting for its manager"), dot: "warn" };
    case "idle":
      if (row.role !== "worker") return { words: "Waiting for events", dot: "idle" };
      return { words: time === undefined ? "Its turn ended" : `Its turn ended ${time} ago`, dot: "idle" };
    case "retrying":
      return { words: "Trying again after an API error", dot: "warn" };
    case "stalled":
      return { words: time === undefined ? "Stalled" : `Stalled for ${time}`, dot: "bad" };
    case "quiet":
      return { words: `Quiet for ${time ?? "a while"}`, dot: "bad" };
  }
  if (doing === "needs-trust" || row.state === "needs-trust") return { words: "Waits for you to trust its folder", dot: "warn" };
  if (doing === undefined && row.state === "needs-attention") return { words: "Waiting for a choice", dot: "warn" };
  if (doing === undefined && row.state === "running") return { words: "Running", dot: "idle" };
  return { words: doing ?? row.state, dot: "idle" };
}

/** What a session works on: its ticket's title, else its ref. */
export function sessionTitle(row: SessionRow): string {
  if (row.role === "manager") return "Manager";
  if (row.role === "triage") return "Daily triage";
  return row.title ?? row.ref;
}

/**
 * The session as the terminal's lines name it, so that keys do not go to the wrong one: its title and its track, as
 * "Manager (Portal)". Where another listed session reads the same, a worker's ref or the track's ref is added.
 */
export function sessionLabel(row: SessionRow, rows: readonly SessionRow[], names: { nameOf(ref: string): string; withRef(ref: string): string }): string {
  const others = rows.filter((r) => r.name !== row.name);
  const title = sessionTitle(row);
  const withTicket = row.role === "worker" && title !== row.ref && others.some((r) => sessionTitle(r) === title) ? `${title} ${row.ref}` : title;
  const { track } = row;
  if (track === undefined) return withTicket;
  // The owner may give two tracks one name.
  const shared = others.some((r) => r.track !== undefined && r.track.toLowerCase() !== track.toLowerCase() && names.nameOf(r.track) === names.nameOf(track));
  return `${withTicket} (${shared ? names.withRef(track) : names.nameOf(track)})`;
}

/** "5 of 8 workers", with the sleeping ones when there are any. */
export function workersLine({ taken, limit, asleep }: WorkerCount): string {
  return `${taken} of ${limit} workers${asleep > 0 ? `, ${asleep} asleep` : ""}`;
}

/** Opens a link from the terminal only when it is http or https, in a new tab that cannot reach this page. */
export function openLink(uri: string, open: (url: string, target: string, features: string) => unknown = (u, t, f) => window.open(u, t, f)): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  open(url.href, "_blank", "noopener,noreferrer");
  return true;
}

/** A text message from the server: `{"error": …}` before it closes. */
export function serverError(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    return typeof parsed.error === "string" ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

/** A text message from the server: `{"ended": …}` before it closes a sign-in's terminal, with the program's exit code, or null for one that was stopped. */
export function serverEnded(text: string): { readonly ended: number | null } | undefined {
  try {
    const { ended } = JSON.parse(text) as { ended?: unknown };
    return typeof ended === "number" || ended === null ? { ended } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * xterm.js's own replies to queries in the output it draws: cursor position
 * and status (CSI … R, CSI … n), device attributes (CSI … c), focus in and out
 * (CSI I, CSI O), window reports (CSI … t), mode reports (CSI ? … $ y), colour
 * and other OSC replies, and DCS replies. tmux already answers the pane's
 * program, so these never go to the session. A modified F3 (CSI 1;m R) looks
 * like a cursor report and is dropped with them.
 */
const REPORTS =
  /^(?:\x1b\[\??[\d;]*[Rn]|\x1b\[[?>=]?[\d;]*c|\x1b\[[IO]|\x1b\[[\d;]*t|\x1b\[\?[\d;]*\$y|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

/** Whether data xterm.js gives is the owner's typing for the session: only while the terminal has focus, never a report. */
export function forwardable(data: string, focused: boolean): boolean {
  return focused && !REPORTS.test(data);
}
