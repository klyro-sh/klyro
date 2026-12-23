import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import type { z } from "zod";
import { isNotFound } from "../fsutil.js";

/** What the two stores in `<state>/identity/` share: the sign-in store (store.ts) and the OAuth clients (oauth.ts). */
export const IDENTITY_LOCK = { waitMs: 10_000, retryMs: 50 } as const;

export class IdentityStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityStoreError";
  }
}

/** The file's contents, undefined when it is missing; IdentityStoreError when it does not parse. */
export async function readStore<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new IdentityStoreError(`${file} is not valid JSON; run \`klyro identity reset\` to start over`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new IdentityStoreError(`${file} does not match its schema; run \`klyro identity reset\` to start over`);
  return parsed.data;
}

export async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Compares two hex SHA-256 hashes in constant time, as the crypto policy asks for every token hash. */
export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 32 random bytes as base64url, without padding: a token, or one half of a refresh token. */
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Hex SHA-256, the only form a token is stored in. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
