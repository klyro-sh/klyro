import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { codexHooks, hookCommands } from "./codex.js";

interface Hook {
  command?: string;
  source: string;
  eventName: string;
  enabled: boolean;
  trustStatus: string;
  matcher: string | null;
}

export function pendingHooks(hooks: Hook[], node: string, bin: string): string[] {
  return hookCommands(node, bin).filter(({ event, command, matcher }) => !hooks.some(h =>
    h.source === "sessionFlags" && h.command === command && h.eventName === event[0]!.toLowerCase() + event.slice(1)
    && h.matcher === (matcher ?? null) && h.enabled === true && ["trusted", "managed"].includes(h.trustStatus)
  )).map(h => h.event);
}

// Read only. The owner reviews definitions in Codex. Never write trust records.
export async function inspectCodexHooks(node: string, bin: string): Promise<string[] | undefined> {
  const child = spawn("codex", ["app-server", ...codexHooks(node, bin)], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 8000);
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
  try {
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "klyro", title: "Klyro", version: "1" }, capabilities: { experimentalApi: true },
    } });
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (message.error) return undefined;
      if (message.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "hooks/list", params: { cwds: [process.cwd()] } });
      }
      if (message.id === 2) {
        const entry = message.result?.data?.[0];
        if (!Array.isArray(entry?.hooks) || entry.errors?.length !== 0) return undefined;
        return pendingHooks(entry.hooks, node, bin);
      }
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdin.end();
    child.kill();
  }
  return undefined;
}
