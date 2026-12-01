/**
 * passwordReset.ts — server-only helpers for the "forgot password" flow.
 *
 * Only import this from code that runs inside server-function handlers
 * (see careersSession.ts for why).
 */

import { SITE_URL } from "../data/seo";
import { LoginLockedError, assertNotLocked } from "./loginThrottle";

/** How long a reset link stays valid. */
export const RESET_TOKEN_MINUTES = 60;

/** Reset-request limits (per 15-minute window, enforced by loginThrottle). */
export const RESET_MAX_PER_EMAIL = 3;
export const RESET_MAX_PER_IP = 10;
/** Wrong / expired token attempts allowed per IP before it is paused. */
export const RESET_MAX_BAD_TOKENS_PER_IP = 10;

/** Throws `message` if any key is locked (the throttle's own text talks about "sign-in"). */
export async function assertResetNotLocked(keys: string[], message: string): Promise<void> {
  try {
    await assertNotLocked(keys);
  } catch (err) {
    if (err instanceof LoginLockedError) throw new Error(message);
    throw err;
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** 256 bits of randomness — unguessable. This is what goes in the emailed link. */
export function generateResetToken(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

/** SHA-256 of the token — the only form that is ever stored in the database. */
export async function hashResetToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return toHex(new Uint8Array(digest));
}

/**
 * Base URL for the link in the email. Deliberately NOT taken from the request's
 * Host header: that would let an attacker make us email a reset link that points
 * at their own domain. Set APP_BASE_URL (e.g. http://localhost:5174) to test
 * locally; production falls back to the canonical site URL.
 */
export function resetBaseUrl(): string {
  return (process.env["APP_BASE_URL"] || SITE_URL).replace(/\/+$/, "");
}
