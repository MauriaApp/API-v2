/**
 * Calendar subscription routes (ICS).
 *
 * POST /aurion/calendar/url     — verifies the credentials, then returns the
 *                                 permanent subscription URL (encrypted
 *                                 payload, identity in the URL since
 *                                 calendar apps cannot send a body).
 * GET  /aurion/calendar/:blob   — what calendar apps poll. Never an error
 *                                 HTTP on a valid blob: every degraded
 *                                 state answers 200 with a valid ICS
 *                                 (stale planning, informational event) so
 *                                 an existing subscription never breaks.
 * POST /aurion/calendar/status  — whether this account's subscription
 *                                 stopped authenticating (banner in the
 *                                 Webapp settings).
 */

import { FastifyInstance } from "fastify";
import Sentry from "@sentry/node";
import { SessionManager } from "../utils/session-manager";
import { AurionPlanning } from "../planning/planning";
import {
    CalendarPayloadError,
    encryptCalendarPayload,
    decryptCalendarPayload,
    hashEmail,
    isCalendarKeyAvailable,
} from "../utils/calendar-crypto";
import {
    getFreshPlanning,
    getStalePlanning,
    joinPlanningScrape,
    planningTtlMs,
    storePlanning,
    type PlanningCacheEntry,
} from "../utils/planning-cache";
import {
    buildIcs,
    buildMessageIcs,
    makeMessageEvent,
    type CalendarEvent,
} from "../utils/ics";
import {
    clearCalendarAuthFailure,
    isCalendarAuthBroken,
    markCalendarAuthFailure,
} from "../utils/calendar-auth-registry";
import { AurionAuthError } from "../utils/session-manager";
import { resolveColleGroup } from "../../supa-data/utils/colles-roster";
import type { ColleGroup } from "../../supa-data/utils/colles-roster";
import { buildColleEvents } from "../utils/colles-schedule";
import { resolveDsEvents } from "../utils/ds-schedule";
import { IdRequest } from "../../../types/aurion";

/** A scrape is capped so a hanging Aurion cannot hang the poll. */
const SCRAPE_TIMEOUT_MS = 20_000;
/** Beyond that, a stale planning also carries an informational event. */
const STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Short client cache for every degraded answer, so clients retry soon. */
const SHORT_CACHE_SECONDS = 15 * 60;

const CALENDAR_BASE_URL =
    process.env.CALENDAR_BASE_URL ?? "https://mauria-api.fly.dev";

const REGENERATE_LINK_EVENT =
    "Mauria : ton mot de passe Aurion a changé, régénère ton lien de synchro dans l'app";
const PLANNING_UNAVAILABLE_EVENT =
    "Mauria : planning temporairement indisponible";

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`Scrape timeout after ${ms} ms`)),
            ms
        );
        // The timer must not keep the process alive on its own.
        timer.unref?.();
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            }
        );
    });
}

/**
 * The planning as the app shows it: CPG students get their khôlles merged
 * in and their CPG2 "DS selon planning" placeholders resolved to the real
 * DS. The roster resolution only matches exact full names here —
 * confirming CPG from Aurion grades would double the scrape load, and a
 * strict match serves every well-formed login without ever risking a
 * stranger's khôlles. Best-effort: a Supabase hiccup serves the raw
 * planning rather than failing the feed.
 */
async function enrichPlanning(
    events: CalendarEvent[],
    email: string,
    start: number,
    end: number
): Promise<CalendarEvent[]> {
    let match: ColleGroup | null = null;
    try {
        match = await resolveColleGroup(email, false);
    } catch (error) {
        console.warn(
            `[aurion-calendar] colles roster unavailable (${hashEmail(email)}): ${error instanceof Error ? error.message : "unknown error"}`
        );
        return events;
    }
    if (!match) {
        return events;
    }
    const resolved = resolveDsEvents(events, match.class);
    const colles = buildColleEvents(match.class, match.group, start, end);
    console.log(
        `[aurion-calendar] colles merged (${hashEmail(email)}): ${match.class}/${match.group}, ${colles.length} khôlles in window`
    );
    return [...resolved, ...colles];
}

/**
 * Scrape the Aurion planning over the subscription window (-7 / +60 days)
 * and prime the cache. A late answer (the timeout rejected first) still
 * stores: the next poll then hits the cache.
 */
async function scrapePlanning(
    email: string,
    password: string
): Promise<PlanningCacheEntry> {
    const start = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const end = Date.now() + 60 * 24 * 60 * 60 * 1000;
    const scrape = async (): Promise<PlanningCacheEntry> => {
        const sessionManager = new SessionManager();
        const aurionPlanning = new AurionPlanning(sessionManager);
        const raw = (await aurionPlanning.getPlanning(
            email,
            password,
            start,
            end
        )) as CalendarEvent[];
        const events = await enrichPlanning(raw, email, start, end);
        events.sort(
            (a, b) => Date.parse(a.start) - Date.parse(b.start)
        );
        const ics = buildIcs(events);
        storePlanning(email, events, ics);
        return { events, fetchedAt: Date.now(), lastGoodIcs: ics };
    };
    const startedAt = Date.now();
    const entry = await withTimeout(scrape(), SCRAPE_TIMEOUT_MS);
    console.log(
        `[aurion-calendar] scrape ok (${hashEmail(email)}): ${entry.events.length} events in ${Date.now() - startedAt} ms`
    );
    return entry;
}

/**
 * Token-bucket rate limit on the GET, per subscription (hashed email):
 * capacity 5, refill 1 token/s. Never keyed by IP: the whole campus sits
 * behind Junia's shared wifi NAT, so one IP is hundreds of legitimate
 * pollers (see the AGENTS.md rate-limiting rule). The email cache does the
 * heavy lifting; this only closes the door on a hammered leaked URL
 * forcing scrapes.
 */
const RATE_CAPACITY = 5;
const RATE_REFILL_PER_SEC = 1;
const rateBuckets = new Map<string, { tokens: number; updatedAt: number }>();

function consumeRateToken(key: string): boolean {
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket) {
        // Crude memory guard: rather drop everything than grow unbounded.
        if (rateBuckets.size > 10_000) {
            rateBuckets.clear();
        }
        rateBuckets.set(key, {
            tokens: RATE_CAPACITY - 1,
            updatedAt: now,
        });
        return true;
    }
    const tokens = Math.min(
        RATE_CAPACITY,
        bucket.tokens +
            ((now - bucket.updatedAt) / 1000) * RATE_REFILL_PER_SEC
    );
    bucket.updatedAt = now;
    if (tokens < 1) {
        bucket.tokens = tokens;
        return false;
    }
    bucket.tokens = tokens - 1;
    return true;
}

export async function calendarRoute(fastify: FastifyInstance) {
    fastify.post<{ Body: IdRequest }>(
        "/aurion/calendar/url",
        {
            schema: {
                description:
                    "Vérifie les identifiants Aurion puis renvoie l'URL permanente de souscription calendrier (ICS). L'URL ne expire jamais ; si le mot de passe Aurion change, il faut en générer une nouvelle.",
                body: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                        password: { type: "string" },
                    },
                    required: ["email", "password"],
                },
                response: {
                    200: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            url: { type: "string" },
                        },
                        required: ["success", "url"],
                    },
                    500: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            error: { type: "string" },
                        },
                        required: ["success", "error"],
                    },
                },
            },
        },
        async (request, reply) => {
            if (!isCalendarKeyAvailable()) {
                return reply.status(503).send({
                    success: false,
                    error: "CALENDAR_ENC_KEY manquante côté serveur",
                });
            }

            // Verify the credentials for real first: an URL must never be
            // distributed with a wrong password inside.
            const sessionManager = new SessionManager();
            try {
                await sessionManager.login(request.body.email, request.body.password, {
                    force: true,
                });
            } catch (error) {
                if (error instanceof AurionAuthError) {
                    return reply.status(500).send({
                        success: false,
                        error: "Identifiants Aurion invalides",
                    });
                }
                Sentry.captureException(error);
                return reply.status(500).send({
                    success: false,
                    error:
                        error instanceof Error
                            ? error.message
                            : "Unknown error",
                });
            }

            const blob = encryptCalendarPayload({
                email: request.body.email,
                password: request.body.password,
            });
            console.log(
                `[aurion-calendar] subscription url generated (${hashEmail(request.body.email)})`
            );
            return {
                success: true,
                url: `${CALENDAR_BASE_URL}/aurion/calendar/${blob}.ics`,
            };
        }
    );

    fastify.get<{ Params: { blob: string } }>(
        "/aurion/calendar/:blob",
        {
            schema: {
                description:
                    "Le flux ICS que les apps calendrier interroguent. Renvoie toujours 200 avec un ICS valide sur un blob valide (cache, stale, event informatif en dégradation). Blob illisible : 404. Martèlement d'une souscription : 429.",
                params: {
                    type: "object",
                    properties: {
                        blob: {
                            type: "string",
                            description: "Charge chiffrée base64url, suffixe .ics",
                        },
                    },
                    required: ["blob"],
                },
            },
        },
        async (request, reply) => {
            const blob = request.params.blob.replace(/\.ics$/, "");
            let payload;
            try {
                payload = decryptCalendarPayload(blob);
            } catch (error) {
                if (!(error instanceof CalendarPayloadError)) {
                    Sentry.captureException(error);
                }
                // Corrupted or very old URL: nothing to salvage, stay silent.
                return reply.status(404).send();
            }

            // Rate-limit per subscription, not per IP (campus NAT) and not
            // before decrypting (the key lives inside the blob).
            if (!consumeRateToken(hashEmail(payload.email))) {
                reply.header("Retry-After", "1");
                return reply.status(429).send();
            }

            const { email, password } = payload;
            const hashed = hashEmail(email);

            const sendIcs = (ics: string, cacheSeconds: number) => {
                reply.header("Content-Type", "text/calendar; charset=utf-8");
                reply.header("Cache-Control", `public, max-age=${cacheSeconds}`);
                return reply.send(ics);
            };

            const fresh = getFreshPlanning(email);
            if (fresh) {
                console.log(`[aurion-calendar] cache hit (${hashed})`);
                const remaining = Math.max(
                    60,
                    Math.ceil(
                        (planningTtlMs() - (Date.now() - fresh.fetchedAt)) / 1000
                    )
                );
                return sendIcs(fresh.lastGoodIcs, remaining);
            }

            console.log(`[aurion-calendar] cache miss, scraping (${hashed})`);
            try {
                const entry = await joinPlanningScrape(email, () =>
                    scrapePlanning(email, password)
                );
                clearCalendarAuthFailure(email);
                return sendIcs(
                    entry.lastGoodIcs,
                    Math.ceil(planningTtlMs() / 1000)
                );
            } catch (error) {
                if (error instanceof AurionAuthError) {
                    // Certain invalid credentials: the password changed and
                    // the URL froze the old one. Say it in the calendar
                    // itself — the subscription keeps working.
                    markCalendarAuthFailure(email);
                    Sentry.captureException(error, {
                        tags: { calendar: "auth-failure" },
                    });
                    return sendIcs(
                        buildMessageIcs(REGENERATE_LINK_EVENT),
                        SHORT_CACHE_SECONDS
                    );
                }

                console.warn(
                    `[aurion-calendar] scrape failed (${hashed}): ${error instanceof Error ? error.message : "unknown error"}`
                );
                Sentry.captureException(error, {
                    tags: { calendar: "scrape-failure" },
                });

                const stale = getStalePlanning(email);
                if (!stale) {
                    // Empty cache (restart) while Aurion is down: a minimal
                    // valid ICS, never a 5xx.
                    return sendIcs(
                        buildMessageIcs(PLANNING_UNAVAILABLE_EVENT),
                        SHORT_CACHE_SECONDS
                    );
                }
                if (Date.now() - stale.fetchedAt > STALE_MAX_AGE_MS) {
                    // Stale for more than a day: keep the planning but say
                    // it is not current.
                    return sendIcs(
                        buildIcs([
                            ...stale.events,
                            makeMessageEvent(PLANNING_UNAVAILABLE_EVENT),
                        ]),
                        SHORT_CACHE_SECONDS
                    );
                }
                return sendIcs(stale.lastGoodIcs, SHORT_CACHE_SECONDS);
            }
        }
    );

    fastify.post<{ Body: IdRequest }>(
        "/aurion/calendar/status",
        {
            schema: {
                description:
                    "Si la souscription calendrier de ce compte est en échec d'auth (mot de passe Aurion changé). Permet la bannière « régénère ton lien » dans l'app.",
                body: {
                    type: "object",
                    properties: {
                        email: { type: "string" },
                        password: { type: "string" },
                    },
                    required: ["email", "password"],
                },
                response: {
                    200: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            data: {
                                type: "object",
                                properties: {
                                    broken: { type: "boolean" },
                                },
                                required: ["broken"],
                            },
                        },
                        required: ["success", "data"],
                    },
                },
            },
        },
        async (request) => {
            return {
                success: true,
                data: {
                    broken: isCalendarAuthBroken(request.body.email),
                },
            };
        }
    );
}
