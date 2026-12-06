/**
 * Keying material for the in-memory session caches (Aurion, print).
 *
 * A cache keyed by email alone is an authentication bypass: for the whole TTL
 * of a cached session, a request carrying the right email and a wrong
 * password adopts that session and serves its data. Keying on a digest of the
 * credentials closes it — a wrong password derives a different key and misses.
 *
 * No encryption key is involved, unlike the calendar payload
 * (routes/aurion/utils/calendar-crypto.ts): that one travels inside a URL that
 * anyone holding the link can read, so it has to be sealed. Here the digest
 * never leaves the process — it is a Map key and nothing else — so a plain
 * one-way function is enough. The salt is drawn at startup rather than read
 * from a secret: it costs nothing to configure, and unsalted digests would
 * hand a GPU an offline password check if they ever leaked into a log or a
 * memory dump. Discarding it on restart is free, since the cached sessions die
 * with the process anyway.
 */

import crypto from "crypto";

/** Per-process salt: nothing here needs to outlive the cache itself. */
const SALT = crypto.randomBytes(32);

/**
 * Stable cache key for a credential pair. Emails are canonicalised the same
 * way the calendar payload canonicalises them, so `Louis@junia.com` and
 * `louis@junia.com` share one session while the password is used verbatim.
 */
export function credentialKey(email: string, password: string): string {
    return crypto
        .createHmac("sha256", SALT)
        .update(JSON.stringify([email.trim().toLowerCase(), password]))
        .digest("hex");
}
