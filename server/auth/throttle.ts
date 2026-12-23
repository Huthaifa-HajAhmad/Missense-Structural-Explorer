/**
 * auth/throttle.ts — brute-force protection for sign-in and first-admin setup.
 *
 * Failures within 15 minutes lock a key for 15 minutes: 5 for one email, 20 for one address. Keys
 * are `ip:<address>` and `email:<lowercased>`, checked together: rotating addresses does not help
 * against one account, and one address cannot spray many accounts. The address limit is higher
 * because a lab shares one NAT address, and one person's typos must not lock out the whole team.
 * Unknown emails are counted exactly like known ones, so the lock reveals nothing about which
 * accounts exist.
 *
 * Visitors reach the app through the Cloudflare Worker and Caddy, so without `EDGE_SHARED_SECRET`
 * configured on both the Worker and the app, `req.ip` is the Cloudflare edge address shared across
 * visitors (Caddy sets `X-Forwarded-For` to `{remote_host}`). When `EDGE_SHARED_SECRET` is set and
 * the Worker sends matching `X-Edge-Auth` plus a valid `X-Edge-Client-IP`, `edgeClientIpMiddleware`
 * (`express-config.ts`) replaces `X-Forwarded-For` with that single address and strips both edge
 * headers so `trust proxy = 1` resolves `req.ip` to the visitor.
 */
import { clearAttempt, getAttempt, inTransaction, putAttempt } from "./store.ts";

export const MAX_FAILURES_PER_EMAIL = 5;
export const MAX_FAILURES_PER_IP = 20;
export const WINDOW_MS = 15 * 60 * 1000;
export const LOCK_MS = 15 * 60 * 1000;

export interface AttemptReservation {
  /** Window start (`first_at`) recorded when each key was incremented. */
  firstAt: Map<string, number>;
}

export type ReserveResult =
  | { ok: true; reservation: AttemptReservation }
  | { ok: false; waitMs: number };

function maxForKey(key: string): number {
  // Only the shared-address key gets the team-sized limit; accounts and the setup secret get 5.
  return key.startsWith("ip:") ? MAX_FAILURES_PER_IP : MAX_FAILURES_PER_EMAIL;
}

/** Milliseconds until the first locked key unlocks, or 0 when none is locked. */
function lockedFor(keys: string[], now: number): number {
  let wait = 0;
  for (const key of keys) {
    const a = getAttempt(key);
    if (a?.locked_until && a.locked_until > now) wait = Math.max(wait, a.locked_until - now);
  }
  return wait;
}

/**
 * Synchronously check whether any key is locked and, if not, reserve one slot on every key before
 * an async password hash/verify runs so parallel guesses cannot bypass the limit. The attempt that
 * reaches `max` sets `locked_until` so the next attempt is refused without hashing while this one
 * still finishes.
 */
export function reserveAttempt(keys: string[], now: number): ReserveResult {
  return inTransaction(() => {
    const wait = lockedFor(keys, now);
    if (wait > 0) return { ok: false, waitMs: wait };
    const firstAt = new Map<string, number>();
    for (const key of keys) {
      const a = getAttempt(key);
      const fresh = !a || now - a.first_at > WINDOW_MS;
      const windowStart = fresh ? now : a.first_at;
      const count = fresh ? 1 : a.count + 1;
      firstAt.set(key, windowStart);
      putAttempt(key, count, windowStart, count >= maxForKey(key) ? now + LOCK_MS : null);
    }
    return { ok: true, reservation: { firstAt } };
  });
}

function releaseKeysInCurrentTx(keys: string[], reservation: AttemptReservation): void {
  for (const key of keys) {
    const expectedStart = reservation.firstAt.get(key);
    if (expectedStart === undefined) continue;
    const a = getAttempt(key);
    if (!a || a.first_at !== expectedStart) continue;
    const count = a.count - 1;
    if (count <= 0) {
      clearAttempt(key);
    } else {
      const lockedUntil = a.locked_until && count < maxForKey(key) ? null : a.locked_until;
      putAttempt(key, count, a.first_at, lockedUntil);
    }
  }
}

/**
 * Undo one reserved slot for each key still in the same window so a valid request or non-credential
 * refusal neither adds to nor wipes concurrent failures on the same key.
 */
export function releaseAttempt(keys: string[], reservation: AttemptReservation): void {
  inTransaction(() => releaseKeysInCurrentTx(keys, reservation));
}

/**
 * Clear non-`ip:` counters on a successful credential check and return each `ip:` key to its count
 * before this attempt without clearing other failures from the same address.
 */
export function recordReservationSuccess(keys: string[], reservation: AttemptReservation): void {
  inTransaction(() => {
    recordSuccess(keys);
    releaseKeysInCurrentTx(keys.filter((k) => k.startsWith("ip:")), reservation);
  });
}

/**
 * A success clears only the account's own counter. Clearing the address counter too would let anyone
 * holding one valid account reset it between guesses at other accounts.
 */
export function recordSuccess(keys: string[]): void {
  for (const key of keys) if (!key.startsWith("ip:")) clearAttempt(key);
}

export function throttleKeys(ip: string | undefined, email?: string): string[] {
  const keys = [`ip:${ip || "unknown"}`];
  if (email) keys.push(`email:${email.trim().toLowerCase()}`);
  return keys;
}
