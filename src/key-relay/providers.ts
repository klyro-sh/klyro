import type { IncomingHttpHeaders } from "node:http";
import { refuseAnthropic, refuseOpenai, type RequestRules } from "./requests.js";

/** The providers the key relay knows (SPEC.md "The key relay"): the one address of each, its headers and its form of an error. */

export type RelayProvider = "anthropic" | "openai";

export interface Provider {
  readonly host: string;
  readonly path: string;
  /** What the program may ask for, below the relay's base path. */
  readonly targets: readonly string[];
  readonly refuse: (body: unknown, rules: RequestRules) => string | undefined;
  /** The headers with the key, and those only this provider has; `asked` are the program's own. */
  readonly headers: (key: string, asked: IncomingHttpHeaders) => Record<string, string>;
  readonly error: (type: string, message: string) => unknown;
}

/** The one value of the program's own headers that goes on. */
const INTERLEAVED = "interleaved-thinking-2025-05-14";

export const PROVIDERS: Readonly<Record<RelayProvider, Provider>> = {
  anthropic: {
    host: "api.anthropic.com",
    path: "/v1/messages",
    targets: ["/messages", "/messages?beta=true"],
    refuse: refuseAnthropic,
    headers: (key, asked) => {
      const betas = String(asked["anthropic-beta"] ?? "").split(",").map((beta) => beta.trim());
      return { "x-api-key": key, "anthropic-version": "2023-06-01", ...(betas.includes(INTERLEAVED) ? { "anthropic-beta": INTERLEAVED } : {}) };
    },
    error: (type, message) => ({ type: "error", error: { type, message } }),
  },
  openai: {
    host: "api.openai.com",
    path: "/v1/responses",
    targets: ["/responses"],
    refuse: refuseOpenai,
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    error: (type, message) => ({ error: { message, type, param: null, code: null } }),
  },
};

const ERROR_TYPES: Readonly<Record<number, string>> = {
  400: "invalid_request_error",
  401: "authentication_error",
  402: "billing_error",
  403: "permission_error",
  413: "request_too_large",
  429: "rate_limit_error",
  504: "timeout_error",
};

/** The type of an error with this status, by Anthropic's names; OpenAI's clients show it and decide by the status. */
export const errorType = (status: number): string => ERROR_TYPES[status] ?? "api_error";
