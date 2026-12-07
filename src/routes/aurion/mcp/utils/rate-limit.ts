/**
 * Sliding-window rate limit for the MCP endpoint.
 *
 * Keyed on the **decrypted identity**, never on the IP: Junia students sit
 * behind the same campus NAT, so an IP bucket would treat hundreds of accounts
 * as one client and 429 legitimate traffic. The identity is the only thing the
 * request tells us that is actually per-user.
 *
 * In memory, like every Mauria cache: a restart empties it, which only means a
 * burst can start over once.
 */

const DEFAULT_LIMIT = 120;
const DEFAULT_WINDOW_MS = 60 * 1000;

type Bucket = number[];

const buckets = new Map<string, Bucket>();
let lastPurge = Date.now();
const PURGE_EVERY_MS = 5 * 60 * 1000;

function limit(): number {
    const parsed = Number(process.env.MCP_RATE_LIMIT_PER_MINUTE);
    return Number.isFinite(parsed) && parsed > 0
        ? Math.floor(parsed)
        : DEFAULT_LIMIT;
}

function purge(now: number, windowMs: number): void {
    if (now - lastPurge < PURGE_EVERY_MS) {
        return;
    }
    lastPurge = now;
    for (const [key, hits] of buckets) {
        const alive = hits.filter((at) => now - at < windowMs);
        if (alive.length === 0) {
            buckets.delete(key);
        } else {
            buckets.set(key, alive);
        }
    }
}

/**
 * Record one hit for `key`. Returns false when the caller is over its budget —
 * the caller answers 429 and does not touch Aurion.
 */
export function consume(key: string): boolean {
    const now = Date.now();
    const windowMs = DEFAULT_WINDOW_MS;
    purge(now, windowMs);

    const hits = (buckets.get(key) ?? []).filter((at) => now - at < windowMs);
    if (hits.length >= limit()) {
        buckets.set(key, hits);
        return false;
    }
    hits.push(now);
    buckets.set(key, hits);
    return true;
}
