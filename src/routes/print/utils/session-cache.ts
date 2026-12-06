/**
 * In-memory cache of authenticated SafeQ print sessions, keyed by an HMAC of
 * the credentials (src/utils/credential-key.ts) — never by the email alone.
 *
 * Every print request used to log in from scratch while the print page polls
 * its read endpoints every 15 seconds — a login-per-poll pattern that looks
 * like a brute-force attack, and that SafeQ's firewall answers by blackholing
 * the caller's IP (silent TCP timeout, see NOTES-infra-fly.md). Reusing the
 * authenticated cookie jar for a few minutes cuts that down to one login per
 * user per window.
 *
 * Keying on the credentials is what keeps the cache from being an
 * authentication bypass: keyed by email alone, a request carrying the right
 * email and any password would adopt the cached session — and on this service
 * that means deleting the owner's jobs or uploading files on their credits.
 * Only cookies are cached, never the email or the password, and the digest
 * only lives as a Map key in RAM. The cache is never persisted: a restart
 * empties it and the next request falls back to a fresh login.
 */

import { CookieJar } from "tough-cookie";

type SessionEntry = {
    cookieJar: CookieJar;
    expiresAt: number;
};

/** Sliding TTL: every cache hit pushes the expiry one window further. */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

function ttlMs(): number {
    const parsed = Number(process.env.PRINT_SESSION_TTL_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TTL_MS;
}

const cache = new Map<string, SessionEntry>();

/** The cached cookie jar for `key`, or null. Slides the TTL on hit. */
export function getCachedSession(key: string): CookieJar | null {
    const now = Date.now();
    for (const [key, entry] of cache) {
        if (entry.expiresAt <= now) {
            cache.delete(key);
        }
    }
    const entry = cache.get(key);
    if (!entry) {
        return null;
    }
    entry.expiresAt = now + ttlMs();
    return entry.cookieJar;
}

export function storeSession(key: string, cookieJar: CookieJar): void {
    cache.set(key, {
        cookieJar,
        expiresAt: Date.now() + ttlMs(),
    });
}

export function invalidateSession(key: string): void {
    cache.delete(key);
}
