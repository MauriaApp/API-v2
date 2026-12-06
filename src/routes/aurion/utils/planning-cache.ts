/**
 * In-memory cache of the planning used by calendar subscriptions.
 *
 * Each calendar-app poll must not trigger a ~5 s Aurion scrape, so the
 * planning is cached per email for a TTL (default 6 h). The last valid ICS
 * is kept beyond the TTL and served when a re-scrape fails (stale-if-error):
 * a slightly old planning is better than a subscription that breaks — some
 * calendar clients disable, or even delete, an agenda that answers errors.
 *
 * Never Supabase, never persisted: a restart empties the cache and the first
 * poll of each user simply re-scrapes.
 */

import type { CalendarEvent } from "./ics";
import { eventKey } from "./ics";

export type PlanningCacheEntry = {
    events: CalendarEvent[];
    fetchedAt: number;
    /** The last successfully built ICS — served as-is when stale. */
    lastGoodIcs: string;
};

/**
 * Keeps the past Aurion no longer serves. A scrape only covers
 * `windowStart` onward, so the events older than that are carried over from
 * the previous entry; everything inside the window is whatever Aurion just
 * said, so a cancelled or moved course disappears instead of lingering.
 * Anything older than `keepFrom` is dropped.
 */
export function mergePlanningHistory(
    previous: readonly CalendarEvent[],
    fresh: readonly CalendarEvent[],
    windowStart: number,
    keepFrom: number
): CalendarEvent[] {
    const served = new Set(fresh.map(eventKey));
    const carried = previous.filter((event) => {
        const at = Date.parse(event.start);
        if (!Number.isFinite(at) || at >= windowStart || at < keepFrom) {
            return false;
        }
        return !served.has(eventKey(event));
    });
    return [...carried, ...fresh].sort(
        (a, b) => Date.parse(a.start) - Date.parse(b.start)
    );
}

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;

export function planningTtlMs(): number {
    const parsed = Number(process.env.CALENDAR_CACHE_TTL_MS);
    return Number.isFinite(parsed) && parsed > 0
        ? parsed
        : DEFAULT_TTL_MS;
}

const cache = new Map<string, PlanningCacheEntry>();

/** The entry for `email` when it is younger than the TTL, null otherwise. */
export function getFreshPlanning(email: string): PlanningCacheEntry | null {
    const entry = cache.get(email);
    if (!entry) {
        return null;
    }
    return Date.now() - entry.fetchedAt < planningTtlMs() ? entry : null;
}

/** The entry for `email` even when expired (stale-if-error), or null. */
export function getStalePlanning(email: string): PlanningCacheEntry | null {
    return cache.get(email) ?? null;
}

export function storePlanning(
    email: string,
    events: CalendarEvent[],
    ics: string
): void {
    cache.set(email, { events, fetchedAt: Date.now(), lastGoodIcs: ics });
}

const inFlightScrapes = new Map<string, Promise<PlanningCacheEntry>>();

/**
 * Single-flight per email: two polls arriving during the same scrape share
 * one Aurion load instead of stacking a duplicate one.
 */
export function joinPlanningScrape(
    email: string,
    scrape: () => Promise<PlanningCacheEntry>
): Promise<PlanningCacheEntry> {
    const inFlight = inFlightScrapes.get(email);
    if (inFlight) {
        return inFlight;
    }
    const promise = scrape().finally(() => {
        inFlightScrapes.delete(email);
    });
    inFlightScrapes.set(email, promise);
    return promise;
}
