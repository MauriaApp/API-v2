/**
 * In-memory cache of authenticated Junia Learning (Moodle) sessions, keyed by
 * an HMAC of the credentials (src/utils/credential-key.ts) — never by the
 * email alone.
 *
 * Logging in to Junia Learning means a full Microsoft OIDC round trip with an
 * interactive A2F validation, which no request can redo transparently — so
 * cached sessions are the only way data requests avoid asking the user to
 * re-validate on every call. As with the Aurion cache, only cookies and page
 * tokens are cached, never credentials, and the cache is never persisted: a
 * restart empties it and the Webapp prompts for the A2F again.
 */

import { CookieJar } from "tough-cookie";
import got from "got";
import type { Got } from "got";

export interface MoodleState {
    sesskey: string;
    userId: number;
}

type SessionEntry = {
    cookieJar: CookieJar;
    moodleState: MoodleState;
    expiresAt: number;
};

/**
 * Thrown by Moodle scraping when the response turns out to be the login page
 * (expired/revoked session). Data routes translate it into the
 * `learningLoginRequired` sentinel so the Webapp opens the A2F modal again.
 */
export class LearningLoginRequiredError extends Error {
    constructor() {
        super("Junia Learning session expirée, reconnexion requise");
        this.name = "LearningLoginRequiredError";
    }
}

/**
 * Moodle sessions last 2 h server-side (sessiontimeout 7200). Re-login costs
 * a full A2F round trip, so the default TTL is generous; every hit slides it
 * further.
 */
const DEFAULT_TTL_MS = 60 * 60 * 1000;

function ttlMs(): number {
    const parsed = Number(process.env.LEARNING_SESSION_TTL_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TTL_MS;
}

const cache = new Map<string, SessionEntry>();

/** The cached entry for `key`, or null. Slides the TTL on hit. */
export function getCachedLearningSession(key: string): SessionEntry | null {
    const now = Date.now();
    const entry = cache.get(key);
    if (!entry || entry.expiresAt <= now) {
        if (entry) {
            cache.delete(key);
        }
        return null;
    }
    entry.expiresAt = now + ttlMs();
    return entry;
}

export function storeLearningSession(
    key: string,
    cookieJar: CookieJar,
    moodleState: MoodleState
): void {
    cache.set(key, {
        cookieJar,
        moodleState,
        expiresAt: Date.now() + ttlMs(),
    });
}

export function invalidateLearningSession(key: string): void {
    cache.delete(key);
    catalogueCache.delete(key);
}

/**
 * The part of the catalogue the student actually uses: they see the branches
 * holding their enrolled courses (JUNIA, CPGE - Ozanam, ...) instead of the
 * 2 800 categories of the site. Computed once per session — it costs three
 * requests.
 */
export interface EnrolledCatalogue {
    /** Page the root screen is shot from; null = the catalogue root. */
    rootParentId: number | null;
    /** Every category on an enrolled course's path; others are hidden. */
    relevantIds: number[];
    /** The student's own courses: a category page lists every visible one. */
    courseIds: number[];
}

const catalogueCache = new Map<
    string,
    { catalogue: EnrolledCatalogue; expiresAt: number }
>();

export function getCachedCatalogue(key: string): EnrolledCatalogue | null {
    const entry = catalogueCache.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
        catalogueCache.delete(key);
        return null;
    }
    return entry.catalogue;
}

/**
 * Drop the cached enrolments of `key` without touching the Moodle session:
 * used by a forced refresh (pull-to-refresh) so a new or lost course shows up
 * immediately instead of after the TTL.
 */
export function invalidateCatalogue(key: string): void {
    catalogueCache.delete(key);
}

export function storeCatalogue(
    key: string,
    catalogue: EnrolledCatalogue
): void {
    catalogueCache.set(key, {
        catalogue,
        expiresAt: Date.now() + ttlMs(),
    });
}

const BASE_URL = "https://junia-learning.com";

/**
 * A got client bound to a cached Moodle session. Feature flows use it for
 * every Junia Learning request; the Moodle pages detect a stale session and
 * throw LearningLoginRequiredError (see the parser).
 */
export function createLearningClient(cookieJar: CookieJar): Got {
    return got.extend({
        cookieJar,
        throwHttpErrors: false,
        followRedirect: false,
        timeout: { request: 30_000 },
        headers: {
            "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",
            "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
            Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
    });
}

/** GET a Moodle page, throwing when the session is dead (login page back). */
export async function getMoodlePage(
    client: Got,
    path: string
): Promise<string> {
    const response = await client.get(`${BASE_URL}${path}`, {
        responseType: "text",
        followRedirect: true,
    });
    if (
        response.statusCode === 200 &&
        !/path-login|login\/index\.php" method="post"/.test(String(response.body))
    ) {
        return String(response.body);
    }
    throw new LearningLoginRequiredError();
}

/** Sesskey + user id parsed from any logged-in Moodle page (M.cfg). */
export function parseMoodleState(html: string): MoodleState {
    const sesskey = String(html).match(/"sesskey":"([^"]+)"/)?.[1];
    const userId = Number(String(html).match(/"userId":(\d+)/)?.[1]);
    if (!sesskey || !Number.isFinite(userId) || userId <= 0) {
        throw new LearningLoginRequiredError();
    }
    return { sesskey, userId };
}

export { BASE_URL as JUNIA_LEARNING_BASE_URL };
