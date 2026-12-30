import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, type Mock, vi } from "vitest";
import type { CodeHostSignIn } from "../../../../src/codehost/sign-in-row";
import { type ConfigView, configCommand, type RemoteView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { at, type Call, stubFetch } from "../../test-fetch";
import { removePasskey, stubPasskey } from "../../test-passkey";
import { configView, SETTINGS_VIEW, valueOf } from "./test-defaults";

const remoteView = (registered: boolean): RemoteView => ({
  enabled: false,
  login: null,
  localUrl: "http://localhost:6767/inbox",
  httpsPort: 8443,
  keys: [],
  passkey: { registered },
  full: false,
});

/** The sign-in to GitHub as the server answers it with all in order. */
export const SIGNED_IN: CodeHostSignIn = { provider: "github", uses: "gh-cli", state: "ok", account: "octo-owner", sessions: "yes", command: null, sentence: "Klyro and its sessions use the sign-in of gh.", installHint: null };

/** A value of POST /admin/config as the config view then holds it. */
const stored = (text: string): string => JSON.stringify(valueOf(text));

/** The row of a setting. */
export function rowOf(key: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-setting="${key}"]`);
  if (row === null) throw new Error(`no row for ${key}`);
  return row;
}
export const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));

interface ConfigServer {
  /** Every request the page made. */
  calls: Call[];
  routes: Record<string, unknown>;
  /** What the owner answers to a question. */
  agree: boolean;
  confirm: Mock<() => boolean>;
  /** Opens the page on a server that stores each value it is sent and answers the whole config. */
  open: (path: string, setup?: { readonly values?: Readonly<Record<string, string>>; readonly passkey?: boolean; readonly view?: ConfigView }) => Promise<void>;
}

/** Sets up a fake config server, passkey and `confirm` for each test of the file that calls it. */
export function useConfigServer(): ConfigServer {
  configure({ asyncUtilTimeout: 10_000 });
  const server: ConfigServer = {
    calls: [],
    routes: {},
    agree: true,
    confirm: vi.fn(() => true),
    open: async (path, { values = {}, passkey = true, view } = {}) => {
      const saved: Record<string, string> = { ...values };
      server.routes = {
        "GET /api/identity": { signIn: false, passkey: true, signedIn: false, recovery: "" },
        "GET /api/settings": SETTINGS_VIEW,
        "GET /api/admin/remote": remoteView(passkey),
        "GET /api/admin/config": view ?? configView(values, passkey),
        "GET /api/admin/linear-key": { status: { state: "none" }, tracker: "github", tracks: [] },
        "GET /api/admin/code-host": { signIn: SIGNED_IN },
        "POST /api/admin/sign": { challenge: "abc" },
        "POST /api/admin/config": ({ key, value }: { key: string; value: string }) => {
          saved[key] = stored(value);
          return { command: configCommand(key, value), config: configView(saved, passkey) };
        },
      };
      at(path);
      render(createElement(App));
      await waitFor(() => rowOf("runner.intervalMinutes"));
      expect(await screen.findByText("http://localhost:6767/inbox")).toBeTruthy();
    },
  };
  beforeEach(() => {
    server.calls = [];
    server.agree = true;
    server.confirm = vi.fn(() => server.agree);
    stubFetch(
      () => server.routes,
      () => server.calls,
    );
    vi.stubGlobal("confirm", server.confirm);
    stubPasskey();
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    removePasskey();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });
  return server;
}
